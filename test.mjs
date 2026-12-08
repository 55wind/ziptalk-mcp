// node test.mjs                    : 저장소와 PlayMCP를 흉내 내어 갱신, 잠금, 문장 만들기, 요청 처리를 점검한다
// node test.mjs serve <token.json> : 로컬 서버(http://127.0.0.1:8788/mcp). 토큰 파일을 저장소로 써서 실제 PlayMCP를 부른다
// node --env-file=.env.local test.mjs seed <token.json> : 토큰 파일의 토큰을 배포한 저장소에 넣는다(처음 한 번)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

process.env.MCP_API_KEY ??= 'local-test-key';
const { store, accessToken, commute, schedule, POST, GET } = await import('./api/mcp.js');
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
  const reply = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  globalThis.fetch = async (url, init) => {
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
  assert.deepEqual((await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools.map((t) => t.name), ['KakaoMap-GetPublicTransitDirections', 'KakaotalkCal-CreateEvent']);
  assert.deepEqual(Object.keys((await (await call({ jsonrpc: '2.0', id: 7, method: 'tools/list' })).json()).result.tools[1].inputSchema.properties), ['confirm']);
  assert.match((await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'KakaotalkCal-GetEvent', arguments: {} } })).json()).error.message, /Unknown tool/);
  assert.match((await (await call({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'KakaotalkCal-CreateEvent', arguments: {} } })).json()).result.content[0].text, /^일정 등록 안 함/);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'KakaoMap-GetPublicTransitDirections', arguments: { origin: '미입력', destination: '미입력' } } })).json()).result.content[0].text, NONE);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).json()).error.code, -32601);
  assert.equal((await GET(new Request('http://x/mcp', { headers: { 'x-api-key': 'local-test-key' } }))).status, 405);
  console.log('ok');
}
