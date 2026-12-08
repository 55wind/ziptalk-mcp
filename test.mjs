// node test.mjs                    : 저장소, PlayMCP, LH 공고 조회 API를 흉내 내어 갱신, 잠금, 문장 만들기, 요청 처리를 점검한다
// node test.mjs serve <token.json> : 로컬 서버(http://127.0.0.1:8788/mcp). 토큰 파일을 저장소로 써서 실제 PlayMCP를 부른다
// node --env-file=.env.local test.mjs seed <token.json> : 토큰 파일의 토큰을 배포한 저장소에 넣는다(처음 한 번)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

process.env.MCP_API_KEY ??= 'local-test-key';
const { store, accessToken, commute, schedule, noticeStatus, openNotices, POST, GET } = await import('./api/mcp.js');
const [mode, file] = process.argv.slice(2);
const fromFile = () => {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { saved, token: { access: saved.accessToken.tokenValue, refresh: saved.refreshToken.tokenValue, expiresAt: Date.parse(saved.accessToken.expiresAt) } };
};

if (mode === 'seed') {
  const { saved, token } = fromFile();
  assert.ok(token.expiresAt > 0, '만료 시각을 읽지 못했습니다');
  await store.cmd('SET', 'playmcp:token', JSON.stringify(token));
  console.log('저장소에 넣었습니다. 액세스 토큰 만료:', saved.accessToken.expiresAt);
} else if (mode === 'serve') {
  const mem = new Map();
  store.cmd = async (op, key, value) => {
    if (key.endsWith(':lock')) {
      if (op === 'DEL') return mem.delete(key) ? 1 : 0;
      if (mem.has(key)) return null;
      mem.set(key, value); return 'OK';
    }
    const { saved, token } = fromFile();
    if (op === 'GET') return JSON.stringify(token);
    const next = JSON.parse(value); // SET: 갱신된 토큰을 같은 파일 형식으로 되돌려 쓴다
    saved.accessToken = { tokenValue: next.access, expiresAt: new Date(next.expiresAt).toISOString() };
    saved.refreshToken.tokenValue = next.refresh;
    fs.writeFileSync(file, JSON.stringify(saved, null, 1));
    return 'OK';
  };
  http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const out = await POST(new Request(`http://127.0.0.1:8788${req.url}`, {
      method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
    }));
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  }).listen(8788, '127.0.0.1', () => console.log('listening http://127.0.0.1:8788/mcp'));
} else {
  const mem = new Map();
  store.cmd = async (op, key, value, flag) => {
    if (op === 'GET') return mem.get(key) ?? null;
    if (op === 'DEL') return mem.delete(key) ? 1 : 0;
    if (flag === 'NX' && mem.has(key)) return null;
    mem.set(key, value); return 'OK';
  };
  let refreshes = 0, upstream = [], toolText = '', upstreamStatus = 200, calendarText = '## 조회된 일정이 없습니다.', created = [];
  let lhCalls = [], lhStatus = 200, lhBody = '';
  const reply = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('apis.data.go.kr')) {
      lhCalls.push(String(url));
      if (lhStatus !== 200) return new Response('down', { status: lhStatus });
      return typeof lhBody === 'string' ? new Response(lhBody, { status: 200 }) : reply(lhBody);
    }
    if (String(url).includes('/oauth2/token')) {
      refreshes++;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(init.body.get('refresh_token'), `r${refreshes - 1}`, '이미 쓴 갱신 토큰을 다시 쓰면 안 된다');
      return reply({ access_token: `a${refreshes}`, refresh_token: `r${refreshes}`, expires_in: 43199 });
    }
    upstream.push(init);
    if (upstreamStatus !== 200) return new Response('down', { status: upstreamStatus });
    const rpc = JSON.parse(init.body);
    if (rpc.method === 'initialize') return reply({ jsonrpc: '2.0', id: rpc.id, result: {} }, { 'mcp-session-id': 'sid' });
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let out = toolText;
    if (rpc.params.name === 'KakaotalkCal-GetEvent') out = calendarText;
    if (rpc.params.name === 'KakaotalkCal-CreateEvent') { created.push(rpc.params.arguments); calendarText = `## 일정
- ${rpc.params.arguments.title}`; out = '등록 완료'; }
    return reply({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: out }] } });
  };
  const put = (expiresInMin) => mem.set('playmcp:token', JSON.stringify({ access: 'a0', refresh: 'r0', expiresAt: Date.now() + expiresInMin * 60000 }));

  // 토큰: 넉넉히 남았으면 갱신하지 않고, 동시에 와도 갱신은 한 번이다
  put(120); assert.equal(await accessToken(), 'a0'); assert.equal(refreshes, 0);
  put(10); assert.deepEqual(await Promise.all([accessToken(), accessToken(), accessToken()]), ['a1', 'a1', 'a1']);
  assert.equal(refreshes, 1); assert.equal(JSON.parse(mem.get('playmcp:token')).refresh, 'r1'); assert.equal(mem.has('playmcp:token:lock'), false);

  // 문장: 입력이 비면 PlayMCP를 부르지 않는다
  const NONE = '통근 조회 안 함: 살 곳과 통근할 곳을 역이나 학교 이름으로 적으면 카카오맵 대중교통 시간을 조회합니다.';
  upstream = [];
  assert.equal(await commute('미입력', '고려대학교'), NONE); assert.equal(await commute('성북구청', ' '), NONE); assert.equal(await commute(undefined, null), NONE);
  assert.equal(upstream.length, 0);

  // 문장: PlayMCP 결과에서 값만 뽑아 한 줄로, 링크는 짧게
  toolText = '대중교통 길찾기 결과입니다.\n- 출발지: 길음역 4호선\n- 도착지: 고려대학교 서울캠퍼스\n- 총 거리: 3.3km\n- 소요시간: 22분\n- 상세 경로는 [카카오맵](https://m.map.kakao.com/scheme/route?sn=%EA%B8%B8%EC%9D%8C%EC%97%AD+4%ED%98%B8%EC%84%A0&en=%EA%B3%A0%EB%A0%A4%EB%8C%80&sp=37.603394782316634,127.02506019737066&ep=37.589526761187834,127.03231892661324&by=PUBLICTRANSIT)을 통해 확인하세요.';
  assert.equal(await commute(' 길음역 ', '고려대학교 서울캠퍼스'),
    '길음역 4호선 → 고려대학교 서울캠퍼스: 대중교통 22분, 3.3km (카카오맵 조회, 조회 시각에 따라 달라짐)\n경로 보기: https://m.map.kakao.com/scheme/route?sn=길음역+4호선&en=고려대&sp=37.603394,127.025060&ep=37.589526,127.032318&by=PUBLICTRANSIT');
  assert.equal(upstream.length, 3);
  assert.equal(upstream[0].headers.authorization, 'Bearer a1');
  assert.equal(upstream[2].headers['mcp-session-id'], 'sid'); assert.equal(upstream[2].headers['mcp-protocol-version'], '2025-06-18');
  assert.deepEqual(JSON.parse(upstream[2].body).params, { name: 'KakaoMap-GetPublicTransitDirections', arguments: { origin: '길음역', destination: '고려대학교 서울캠퍼스' } });

  // 문장: 못 찾았거나 PlayMCP가 죽어도 오류 대신 문장을 돌려준다
  toolText = 'Origin location not found.';
  assert.equal(await commute('없는곳', '고려대학교'), "통근 조회 실패: 카카오맵에서 '없는곳'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.");
  toolText = 'Destination location not found.';
  assert.match(await commute('길음역', '없는곳'), /^통근 조회 실패: 카카오맵에서 '없는곳'의 위치를/);
  toolText = '경로가 없습니다';
  assert.match(await commute('길음역', '제주도'), /^통근 조회 실패: 카카오맵에서 '길음역'에서 '제주도'까지 가는 대중교통 경로를/);
  upstreamStatus = 503;
  assert.equal(await commute('길음역', '고려대학교'), '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.');
  mem.delete('playmcp:token'); upstreamStatus = 200; // 저장소에 토큰이 없어도 문장을 돌려준다
  assert.match(await commute('길음역', '고려대학교'), /^통근 조회 실패: 카카오맵 조회 서버가/);

  // 일정 등록: 확인 문구가 있을 때만, 한 번만
  put(120); upstream = [];
  const EVENT = { title: '[집톡] 청약 신청', startAt: '2099-12-14T10:00:00', endAt: '2099-12-16T16:00:00' };
  const WHAT = '[집톡] 청약 신청, 2099-12-14 10:00부터 2099-12-16 16:00까지 (집톡에 연결된 카카오 계정의 톡캘린더)';
  assert.match(await schedule('일정을 등록해 줘', EVENT), /^일정 등록 안 함: "일정 등록 확인"이라고/);
  assert.match(await schedule(undefined, EVENT), /^일정 등록 안 함/);
  assert.match(await schedule('일정 등록 확인', { ...EVENT, startAt: '2099-12-14 10:00' }), /^일정 등록 실패: 등록할 일정의 제목이나 시각/);
  assert.match(await schedule('일정 등록 확인', { ...EVENT, startAt: '2020-01-01T10:00:00', endAt: '2020-01-02T10:00:00' }), /^일정 등록 안 함: 이미 끝난 일정/);
  assert.equal(upstream.length, 0); assert.equal(created.length, 0);
  calendarText = 'MCP tool error: boom';
  assert.equal(await schedule('일정 등록 확인', EVENT), '일정 등록 실패: 톡캘린더 서버가 응답하지 않았습니다.'); assert.equal(created.length, 0);
  calendarText = '## 조회된 일정이 없습니다.';
  mem.set('playmcp:calendar:lock', '1');
  assert.match(await schedule('일정 등록 확인', EVENT), /^일정 등록 중입니다/); assert.equal(created.length, 0);
  mem.delete('playmcp:calendar:lock');
  assert.equal(await schedule('네, 일정 등록 확인!', EVENT), `등록했습니다: ${WHAT}`);
  assert.deepEqual(created, [{ title: EVENT.title, time: { startAt: EVENT.startAt, endAt: EVENT.endAt } }]);
  assert.deepEqual(JSON.parse(upstream.findLast((u) => JSON.parse(u.body).params?.name === 'KakaotalkCal-GetEvent').body).params.arguments, { from: '2099-12-14', to: '2099-12-17' });
  assert.equal(await schedule('일정 등록 확인', EVENT), `이미 등록되어 있습니다: ${WHAT}`);
  assert.equal(created.length, 1); assert.equal(mem.has('playmcp:calendar:lock'), false);

  // LH 공고 조회: 고정 조건으로 한 번 받아 5분 동안 쓰고, 어떤 경우에도 오류 대신 문장을 돌려준다
  const row = (o) => ({ PAN_ID: '1', PAN_NM: '', CNP_CD_NM: '서울특별시', PAN_SS: '공고중', PAN_NT_ST_DT: '2026.12.03', CLSG_DT: '2026.12.16', DTL_URL: 'https://apply.lh.or.kr/x', ...o });
  const MINE = row({ PAN_ID: '2015122300021160', PAN_NM: '[서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고', DTL_URL: 'https://apply.lh.or.kr/a' });
  const DORM = row({ PAN_ID: '2015122300021163', PAN_NM: '[서울지역본부] 26년 4차 기숙사형 청년주택 예비입주자 모집 공고', DTL_URL: 'https://apply.lh.or.kr/b' });
  const CLOSED = row({ PAN_ID: '3', PAN_NM: '[경기북부] 청년 매입임대주택 선착순 예비입주자 모집공고', PAN_SS: '접수마감', CNP_CD_NM: '경기도' });
  const lhJson = (rows) => [{ dsSch: [{ PAGE: '1' }] }, { dsList: rows, resHeader: [{ SS_CODE: 'Y', RS_DTTM: '20261209031500' }] }];
  const T0 = Date.parse('2026-12-09T03:15:00+09:00'), MIN = 60000, ID = 'LH-SEOUL-2026-4';
  const DOWN = '공고 조회 실패: LH 공고 조회 서버가 응답하지 않았습니다. 판정에는 영향이 없습니다.';
  delete process.env.DATA_GO_KR_KEY;
  assert.equal(await noticeStatus(`공고: ${ID}`, T0), DOWN); assert.equal(lhCalls.length, 0); // 키가 없으면 부르지 않는다
  process.env.DATA_GO_KR_KEY = 'k+y/=';
  assert.equal(await noticeStatus('SH-2026-2', T0), '공고 조회 안 함: 집톡이 점검하는 공고가 아닙니다.');
  assert.match(await noticeStatus(undefined, T0), /^공고 조회 안 함/); assert.equal(lhCalls.length, 0);
  lhBody = lhJson([MINE, DORM, CLOSED]);
  assert.equal(await noticeStatus(ID, T0), 'LH 공고 조회: 공고중, 게시 2026. 12. 3., 마감 2026. 12. 16., 정정공고 표시 없음 (LH 분양임대공고문 조회 API, 2026-12-09 03:15 조회)');
  const sent = new URL(lhCalls[0]).searchParams; // 조회 조건은 고정이고 사용자 입력이 들어가지 않는다
  assert.deepEqual(Object.fromEntries(sent), { serviceKey: 'k+y/=', PG_SZ: '100', PAGE: '1', PAN_NM: '청년', PAN_ST_DT: '20260811', PAN_ED_DT: '20261210' });
  assert.equal(await openNotices(T0 + 4 * MIN), [
    '지금 공고 중인 LH 청년 관련 공고 2건 (LH 분양임대공고문 조회 API, 2026-12-09 03:15 조회)',
    '- [서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고 | 서울특별시 | 공고중 | 마감 2026. 12. 16. | 집톡 점검 대상',
    '  https://apply.lh.or.kr/a',
    '- [서울지역본부] 26년 4차 기숙사형 청년주택 예비입주자 모집 공고 | 서울특별시 | 공고중 | 마감 2026. 12. 16.',
    '  https://apply.lh.or.kr/b',
  ].join('\n'));
  assert.equal(lhCalls.length, 1); // 5분 안에는 다시 부르지 않는다
  // 정정공고가 보이면 경고 줄을 붙인다
  lhBody = lhJson([row({ ...MINE, PAN_ID: '9', PAN_NM: '[정정공고][서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고', PAN_SS: '정정공고중' }), MINE, DORM]);
  assert.equal(await noticeStatus(ID, T0 + 6 * MIN), 'LH 공고 조회: 공고중, 게시 2026. 12. 3., 마감 2026. 12. 16., 정정공고 표시 있음 (LH 분양임대공고문 조회 API, 2026-12-09 03:21 조회)\n주의: 정정공고가 올라와 있습니다. 규칙표 v1은 2026. 12. 3. 공고 기준이므로 LH청약플러스에서 정정 내용을 확인하세요.');
  assert.equal(lhCalls.length, 2);
  // 원래 공고 줄이 사라지고 정정공고만 다른 공고 ID로 남아도 이름으로 찾는다
  lhBody = lhJson([row({ PAN_ID: '9', PAN_NM: '[정정공고][서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고', PAN_NT_ST_DT: '2026.12.10', PAN_SS: '접수중' }), DORM]);
  assert.match(await noticeStatus(ID, T0 + 12 * MIN), /^LH 공고 조회: 접수중, 게시 2026\. 12\. 10\., 마감 2026\. 12\. 16\., 정정공고 표시 있음 \(LH 분양임대공고문 조회 API, 2026-12-09 03:27 조회\)\n주의:/);
  // 서버가 죽으면 30분 안의 지난 결과를 쓰고, 그 뒤에는 문장을 돌려준다
  lhStatus = 503;
  assert.match(await noticeStatus(ID, T0 + 20 * MIN), /03:27 조회/);
  assert.equal(await noticeStatus(ID, T0 + 60 * MIN), DOWN);
  assert.equal(await openNotices(T0 + 60 * MIN), '지금 공고 중인 LH 청년 관련 공고는 LH청약플러스(https://apply.lh.or.kr)에서 확인해 주세요. LH 공고 조회 서버가 응답하지 않았습니다.');
  // 오류 응답(XML)도 실패로 본다
  lhStatus = 200; lhBody = '<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>';
  assert.equal(await noticeStatus(ID, T0 + 61 * MIN), DOWN);
  lhBody = { resHeader: [{ SS_CODE: 'N' }] };
  assert.equal(await noticeStatus(ID, T0 + 61 * MIN), DOWN);
  // 결과에 공고가 없거나 열린 공고가 없으면 그렇게 말한다
  lhBody = lhJson([DORM]);
  assert.equal(await noticeStatus(ID, T0 + 62 * MIN), '공고 조회 실패: LH 공고 조회 결과에 이 공고가 없습니다. 판정에는 영향이 없습니다.');
  lhBody = lhJson([CLOSED]);
  assert.equal(await openNotices(T0 + 70 * MIN), '지금 공고 중인 LH 청년 관련 공고가 없습니다. (LH 분양임대공고문 조회 API, 2026-12-09 04:25 조회)');
  // 열린 공고가 다섯 건을 넘으면 다섯 건만 보여 주고 나머지 건수를 적는다
  lhBody = lhJson([1, 2, 3, 4, 5, 6, 7].map((n) => row({ PAN_ID: `7${n}`, PAN_NM: `청년 공고 ${n}`, PAN_SS: n % 2 ? '공고중' : '접수중' })));
  const many = (await openNotices(T0 + 80 * MIN)).split('\n');
  assert.equal(many[0], '지금 공고 중인 LH 청년 관련 공고 7건 (LH 분양임대공고문 조회 API, 2026-12-09 04:35 조회)');
  assert.equal(many.length, 12); assert.equal(many[11], '나머지 2건은 LH청약플러스(https://apply.lh.or.kr)에서 볼 수 있습니다.');

  // 요청 처리
  const call = (rpc, key = 'local-test-key') => POST(new Request('http://x/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(rpc),
  }));
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong')).status, 401);
  // 키를 두지 않은 배포(플랫폼 안)에서는 헤더 없이 받는다
  delete process.env.MCP_API_KEY;
  assert.equal((await POST(new Request('http://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }))).status, 200);
  process.env.MCP_API_KEY = 'local-test-key';
  assert.equal((await (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json()).result.protocolVersion, '2025-11-25');
  assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools.map((t) => t.name), ['KakaoMap-GetPublicTransitDirections', 'KakaotalkCal-CreateEvent', 'LH-GetNoticeStatus', 'LH-ListOpenNotices']);
  assert.deepEqual(Object.keys((await (await call({ jsonrpc: '2.0', id: 7, method: 'tools/list' })).json()).result.tools[1].inputSchema.properties), ['confirm']);
  assert.match((await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'KakaotalkCal-GetEvent', arguments: {} } })).json()).error.message, /Unknown tool/);
  assert.match((await (await call({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'KakaotalkCal-CreateEvent', arguments: {} } })).json()).result.content[0].text, /^일정 등록 안 함/);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'KakaoMap-GetPublicTransitDirections', arguments: { origin: '미입력', destination: '미입력' } } })).json()).result.content[0].text, NONE);
  lhBody = lhJson([MINE]); // 도구 호출로도 같은 문장이 나온다(실제 시각 기준이라 새로 조회한다)
  assert.match((await (await call({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'LH-GetNoticeStatus', arguments: { notice: ID } } })).json()).result.content[0].text, /^LH 공고 조회: 공고중, 게시 2026\. 12\. 3\., 마감 2026\. 12\. 16\., 정정공고 표시 없음/);
  assert.match((await (await call({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'LH-ListOpenNotices', arguments: { request: '아무 글' } } })).json()).result.content[0].text, /^지금 공고 중인 LH 청년 관련 공고 1건/);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).json()).error.code, -32601);
  assert.equal((await GET(new Request('http://x/mcp', { headers: { 'x-api-key': 'local-test-key' } }))).status, 405);
  console.log('ok');
}
