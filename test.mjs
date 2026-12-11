// node test.mjs                    : 저장소, PlayMCP, LH 공고 조회 API, SH 공급계획 API를 흉내 내어 갱신, 잠금, 문장 만들기, 주택군 추천, 요청 처리를 점검한다
// node test.mjs serve <token.json> : 로컬 서버(http://127.0.0.1:8788/mcp). 토큰 파일을 저장소로 써서 실제 PlayMCP를 부른다
// node --env-file=.env.local test.mjs seed <token.json> : 토큰 파일의 토큰을 배포한 저장소에 넣는다(처음 한 번)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

process.env.MCP_API_KEY ??= 'local-test-key';
const { store, accessToken, commute, schedule, noticeStatus, openNotices, notices, recommend, POST, GET } = await import('./api/mcp.js');
const { HOUSING, DORM_HOUSING } = await import('./api/housing.js');
const { createApp, LIMIT } = await import('./server.js');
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
      if (op === 'GET') return mem.get(key) ?? null;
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
  let lockValues = [];
  let setFailCount = 0;
  let onTokenSet = null;
  store.cmd = async (op, key, value, flag) => {
    if (op === 'GET') return mem.get(key) ?? null;
    if (op === 'DEL') return mem.delete(key) ? 1 : 0;
    if (flag === 'NX') {
      if (mem.has(key)) return null;
      lockValues.push(value);
      mem.set(key, value);
      return 'OK';
    }
    if (op === 'SET' && key === 'playmcp:token' && setFailCount > 0) {
      setFailCount--;
      throw new Error('transient redis error');
    }
    if (op === 'SET' && key === 'playmcp:token' && onTokenSet) onTokenSet();
    mem.set(key, value); return 'OK';
  };
  let refreshes = 0, upstream = [], toolText = '', upstreamStatus = 200, calendarText = '## 조회된 일정이 없습니다.', created = [];
  let lhCalls = [], lhStatus = 200, lhBody = '', lhDelay = 0;
  let shCalls = [], shStatus = 200, shBody = { data: [] }, shDelay = 0;
  let boardCalls = [], boardStatus = 200, boardHtml = '', searchHtml = '';
  let throttle = 0, throttleRetryAfter = null;
  let omitSessionId = false;
  let forceUnauthorizedOnce = false;
  let rejectAccess = null; // 이 액세스 토큰이면 게이트웨이가 모든 요청을 401로 거절
  let sseMode = false;
  let isErrorResult = false;
  let playmcpDelay = 0, inFlightPlaymcp = 0, maxInFlightPlaymcp = 0;
  const reply = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.odcloud.kr')) {
      shCalls.push(String(url));
      if (shDelay) await new Promise((r) => setTimeout(r, shDelay));
      return shStatus === 200 ? reply(shBody) : new Response('down', { status: shStatus });
    }
    if (String(url).includes('i-sh.co.kr')) {
      boardCalls.push(String(url));
      if (boardStatus !== 200) return new Response('down', { status: boardStatus });
      return new Response(String(url).includes('srchWord=') ? searchHtml : boardHtml, { status: 200 });
    }
    if (String(url).includes('apis.data.go.kr')) {
      lhCalls.push(String(url));
      if (lhDelay) await new Promise((r) => setTimeout(r, lhDelay));
      if (lhStatus !== 200) return new Response('down', { status: lhStatus });
      return typeof lhBody === 'string' ? new Response(lhBody, { status: 200 }) : reply(lhBody);
    }
    if (String(url).includes('/oauth2/token')) {
      refreshes++;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(init.body.get('refresh_token'), `r${refreshes - 1}`, '이미 쓴 갱신 토큰을 다시 쓰면 안 된다');
      return reply({ access_token: `a${refreshes}`, refresh_token: `r${refreshes}`, expires_in: 43199 });
    }
    inFlightPlaymcp++;
    if (inFlightPlaymcp > maxInFlightPlaymcp) maxInFlightPlaymcp = inFlightPlaymcp;
    try {
      upstream.push(init);
      if (playmcpDelay) await new Promise((r) => setTimeout(r, playmcpDelay));
      if (throttle > 0) {
        throttle--;
        const h = throttleRetryAfter !== null ? { 'retry-after': String(throttleRetryAfter) } : {};
        return new Response('', { status: 429, headers: h });
      }
      if (upstreamStatus !== 200) return new Response('down', { status: upstreamStatus });
      if (rejectAccess && init.headers.authorization === `Bearer ${rejectAccess}`) return new Response('unauthorized', { status: 401 });
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        const hdrs = omitSessionId ? {} : { 'mcp-session-id': 'sid' };
        return reply({ jsonrpc: '2.0', id: rpc.id, result: {} }, hdrs);
      }
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      if (forceUnauthorizedOnce) {
        forceUnauthorizedOnce = false;
        return new Response('unauthorized', { status: 401 });
      }
      let out = typeof toolText === 'function' ? toolText(rpc.params.arguments) : toolText;
      if (rpc.params.name === 'KakaotalkCal-GetEvent') out = calendarText;
      if (rpc.params.name === 'KakaotalkCal-CreateEvent') {
        created.push(rpc.params.arguments);
        calendarText = `${calendarText.startsWith('## 일정') ? calendarText : '## 일정'}\n- ${rpc.params.arguments.title}`;
        out = '등록 완료';
      }
      const payload = { jsonrpc: '2.0', id: rpc.id, result: { ...(isErrorResult ? { isError: true } : {}), content: [{ type: 'text', text: out }] } };
      if (sseMode) {
        const body = `event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\nevent: message\r\ndata: ${JSON.stringify(payload)}\r\ndata: [DONE]\r\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return reply(payload);
    } finally {
      inFlightPlaymcp--;
    }
  };
  const put = (expiresInMin, access = 'a0', refresh = 'r0') => mem.set('playmcp:token', JSON.stringify({ access, refresh, expiresAt: Date.now() + expiresInMin * 60000 }));

  // 1. 토큰 갱신, UUID 잠금 토큰, 소유자 검증 DEL, Redis SET 재시도 백오프
  put(120); assert.equal(await accessToken(), 'a0'); assert.equal(refreshes, 0);
  put(10); lockValues = [];
  assert.deepEqual(await Promise.all([accessToken(), accessToken(), accessToken()]), ['a1', 'a1', 'a1']);
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse(mem.get('playmcp:token')).refresh, 'r1');
  assert.equal(mem.has('playmcp:token:lock'), false);
  assert.match(lockValues[0], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '잠금 값은 UUID여야 한다');

  // 잠금이 만료되어 다른 워커가 새 토큰으로 잠금을 잡았으면 기존 워커가 DEL 하면 안 된다
  put(10, 'a1', 'r1');
  setFailCount = 1; // SET 1회 실패 후 백오프 재시도로 성공
  onTokenSet = () => { mem.set('playmcp:token:lock', 'other-worker-lock'); };
  assert.equal(await accessToken(), 'a2');
  assert.equal(mem.get('playmcp:token:lock'), 'other-worker-lock', '소유권이 다른 잠금을 삭제하면 안 된다');
  mem.delete('playmcp:token:lock');
  onTokenSet = null;

  // 2. 문장: 입력이 비거나 확장된 blank 값이면 PlayMCP를 부르지 않는다
  const NONE = '통근 조회 안 함: 살 곳과 통근할 곳을 역이나 학교 이름으로 적으면 카카오맵 대중교통 시간을 조회합니다.';
  upstream = [];
  for (const b of ['미입력', '모름', '없음', '미정', '해당 없음', '해당없음', '알 수 없음', 'null', 'NONE', 'n/a', 'N/A', '-', ' ', '\n\t']) {
    assert.equal(await commute(b, '고려대학교'), NONE, `blank 처리 실패: ${JSON.stringify(b)}`);
  }
  assert.equal(await commute('성북구청', ' '), NONE);
  assert.equal(await commute(undefined, null), NONE);
  assert.equal(upstream.length, 0);

  // 3. 문장: PlayMCP 결과에서 값만 뽑아 한 줄로, 링크는 짧게(공백/괄호/대괄호는 인코딩 유지), 제어문자 제거
  toolText = '대중교통 길찾기 결과입니다.\n- 출발지: 길음역 4호선\n- 도착지: 고려대학교 서울캠퍼스\n- 총 거리: 3.3km\n- 소요시간: 22분\n- 상세 경로는 [카카오맵](https://m.map.kakao.com/scheme/route?sn=%EA%B8%B8%EC%9D%8C%EC%97%AD+4%ED%98%B8%EC%84%A0&en=%EA%B3%A0%EB%A0%A4%EB%8C%80%20%28%EC%95%88%EC%95%94%29%5B1%5D&sp=37.603394782316634,127.02506019737066&ep=37.589526761187834,127.03231892661324&by=PUBLICTRANSIT)을 통해 확인하세요.';
  const C0 = Date.now();
  assert.equal(
    await commute(' 길음역\x00\n ', '고려대학교\r\n서울캠퍼스', C0),
    '길음역 4호선 → 고려대학교 서울캠퍼스: 대중교통 22분, 3.3km (카카오맵 조회, 조회 시각에 따라 달라짐)\n경로 보기: https://m.map.kakao.com/scheme/route?sn=길음역+4호선&en=고려대%20%28안암%29%5B1%5D&sp=37.603394,127.025060&ep=37.589526,127.032318&by=PUBLICTRANSIT',
  );
  assert.equal(upstream.length, 3);
  assert.equal(upstream[0].headers.authorization, 'Bearer a2');
  assert.equal(upstream[2].headers['mcp-session-id'], 'sid');
  assert.equal(upstream[2].headers['mcp-protocol-version'], '2025-06-18');
  assert.deepEqual(JSON.parse(upstream[2].body).params, { name: 'KakaoMap-GetPublicTransitDirections', arguments: { origin: '길음역', destination: '고려대학교 서울캠퍼스' } });

  // 같은 (출발지, 도착지)는 10분 캐시에 적중해 PlayMCP를 다시 부르지 않는다
  assert.match(await commute('길음역', '고려대학교 서울캠퍼스', C0 + 5 * 60000), /^길음역 4호선 → /);
  assert.equal(upstream.length, 3);
  // 10분이 지나면 캐시가 만료되고 연 세션은 재사용한다(요청 1회)
  assert.match(await commute('길음역', '고려대학교 서울캠퍼스', C0 + 11 * 60000), /^길음역 4호선 → /);
  assert.equal(upstream.length, 4);
  // 과거 시각(now < cache.at)은 캐시를 재사용하지 않는다
  assert.match(await commute('길음역', '고려대학교 서울캠퍼스', C0 + 10 * 60000), /^길음역 4호선 → /);
  assert.equal(upstream.length, 5);

  // 429 재시도(Retry-After 헤더 반영)
  throttle = 1;
  throttleRetryAfter = 0.02;
  assert.match(await commute('성신여대입구역', '고려대학교 서울캠퍼스', C0), /^길음역 4호선 → /);
  assert.equal(upstream.length, 7);
  throttleRetryAfter = null;

  // parseRoute: 굵게/공백이 섞인 라벨도 파싱한다
  toolText = '대중교통 길찾기 결과입니다.\n- **출발지** : **성신여대입구역**\n- **도착지:** 고려대\n- __총 거리__ : 2.1km\n- **소요시간**: 15분\n- 링크: https://m.map.kakao.com/scheme/route?sp=37.59,127.01&ep=37.58,127.03';
  assert.equal(
    await commute('성신여대', '고려대', C0),
    '성신여대입구역 → 고려대: 대중교통 15분, 2.1km (카카오맵 조회, 조회 시각에 따라 달라짐)\n경로 보기: https://m.map.kakao.com/scheme/route?sp=37.59,127.01&ep=37.58,127.03',
  );

  // SSE 응답 파싱(끝에서부터 유효 JSON 탐색, [DONE] 무시) 및 isError 처리
  sseMode = true;
  assert.match(await commute('안암역', '고려대', C0), /^성신여대입구역 → 고려대/);
  isErrorResult = true;
  assert.equal(await commute('보문역', '고려대', C0), '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.');
  isErrorResult = false;
  sseMode = false;

  // tools/call이 401을 한 번 받으면(게이트웨이가 세션을 잊음) 같은 토큰으로 세션만 다시 열고, 갱신 토큰은 돌리지 않는다
  forceUnauthorizedOnce = true;
  const refBefore401 = refreshes;
  upstream = [];
  assert.match(await commute('한성대입구역', '고려대', C0), /^성신여대입구역 → 고려대/);
  assert.equal(refreshes, refBefore401, 'tools/call 401 한 번으로 갱신 토큰을 돌리면 안 된다');
  assert.equal(upstream.filter((u) => JSON.parse(u.body).method === 'initialize').length, 1, '세션을 다시 열어야 한다');
  // 게이트웨이가 지금 토큰을 세션 열기까지 거절하면 그때 한 번 갱신한다(앞 시험의 갱신 시각은 지워 10분 제한 밖으로 둔다)
  { const tk = JSON.parse(mem.get('playmcp:token')); delete tk.refreshedAt; mem.set('playmcp:token', JSON.stringify(tk)); }
  rejectAccess = `a${refreshes}`;
  assert.match(await commute('삼선교', '고려대', C0), /^성신여대입구역 → 고려대/);
  assert.equal(refreshes, refBefore401 + 1, '세션 열기가 401이면 토큰을 갱신해야 한다');
  assert.equal(upstream.at(-1).headers.authorization, `Bearer a${refreshes}`);
  assert.ok(JSON.parse(mem.get('playmcp:token')).refreshedAt > 0, '갱신 시각을 남겨야 한다');
  // 갱신한 토큰도 곧바로 거절되면 10분 안에는 다시 돌리지 않고 실패 문장을 돌려준다
  rejectAccess = `a${refreshes}`;
  assert.equal(await commute('돈암동', '고려대', C0), '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.');
  assert.equal(refreshes, refBefore401 + 1, '10분 안에 갱신 토큰을 다시 돌리면 안 된다');
  rejectAccess = null;

  // 동시 호출 상한(최대 7) 및 routeCache 200건 상한
  playmcpDelay = 25;
  inFlightPlaymcp = 0; maxInFlightPlaymcp = 0;
  await Promise.all(Array.from({ length: 8 }, (_, i) => commute(`출발${i}`, '목적지', C0)));
  assert.ok(maxInFlightPlaymcp <= 7 && maxInFlightPlaymcp >= 4, `동시 호출 상한 위반: ${maxInFlightPlaymcp}`);
  playmcpDelay = 0;

  // 캐시 최대 200건 상한 확인 (201건 넣으면 첫 번째 키가 밀려난다)
  for (let i = 0; i < 201; i++) {
    await commute(`캐시출발${i}`, '캐시도착', C0);
  }
  const beforeEvicted = upstream.length;
  await commute('캐시출발0', '캐시도착', C0);
  assert.equal(upstream.length, beforeEvicted + 1, '200건 초과 시 가장 오래된 캐시 항목이 제거되어야 한다');

  // 문장: 못 찾았거나 PlayMCP가 죽어도 오류 대신 문장을 돌려준다
  toolText = 'Origin location not found.';
  assert.equal(await commute('없는곳', '고려대학교', C0), "통근 조회 실패: 카카오맵에서 '없는곳'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.");
  toolText = 'Destination location not found.';
  assert.match(await commute('길음역', '없는곳', C0), /^통근 조회 실패: 카카오맵에서 '없는곳'의 위치를/);
  toolText = '경로가 없습니다';
  assert.match(await commute('길음역', '제주도', C0), /^통근 조회 실패: 카카오맵에서 '길음역'에서 '제주도'까지 가는 대중교통 경로를/);
  upstreamStatus = 503;
  assert.equal(await commute('길음역', '고려대학교', C0), '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.');
  mem.delete('playmcp:token'); upstreamStatus = 200; // 저장소에 토큰이 없어도 문장을 돌려준다
  assert.match(await commute('길음역', '고려대학교', C0), /^통근 조회 실패: 카카오맵 조회 서버가/);

  // mcp-session-id 헤더가 없는 응답에서도 "null" 헤더를 보내지 않는다 & single-flight open()
  put(120, `a${refreshes}`, `r${refreshes}`);
  omitSessionId = true;
  upstream = [];
  toolText = '대중교통 길찾기 결과입니다.\n- 출발지: 혜화역\n- 도착지: 종로\n- 총 거리: 1.5km\n- 소요시간: 10분';
  // 세션이 없는 상태를 만들기 위해 토큰 값을 바꾼 뒤 동시 요청 3건을 보낸다
  put(120, 'a-fresh-sf', `r${refreshes}`);
  playmcpDelay = 20;
  await Promise.all([commute('혜화1', '종로', C0), commute('혜화2', '종로', C0), commute('혜화3', '종로', C0)]);
  playmcpDelay = 0;
  const initCalls = upstream.filter((u) => JSON.parse(u.body).method === 'initialize');
  assert.equal(initCalls.length, 1, '동시 세션 오픈은 single-flight로 1회만 initialize 해야 한다');
  const toolCallAfterOmit = upstream.find((u) => JSON.parse(u.body).method === 'tools/call');
  assert.equal('mcp-session-id' in toolCallAfterOmit.headers, false, 'mcp-session-id가 없으면 헤더를 넣지 말아야 한다');
  omitSessionId = false;

  // 4. 일정 등록: 확인 문구(부정어 차단), 끝난 일정은 빼기, 팀 톡캘린더에는 없는 것만 등록, 내 캘린더 원클릭 링크
  put(120, 'a-cal', `r${refreshes}`);
  upstream = [];
  const NOW = Date.parse('2026-12-11T18:00:00+09:00');
  assert.match(await schedule('일정을 등록해 줘', NOW), /^일정 등록 안 함: "일정 등록 확인"이라고/);
  assert.match(await schedule(undefined, NOW), /^일정 등록 안 함/);
  for (const neg of ['일정 등록 확인 안 해', '일정 등록 확인안함', '일정 등록 확인 취소', '일정 등록 확인 말고', '아니 일정 등록 확인', '일정 등록 확인하지 마', '일정 등록 확인 하지마세요', '일정 등록 확인 안 하고 싶어요', '일정 등록 확인 아니고 목록', '청약 일정 캘린더에 등록해줘']) {
    assert.match(await schedule(neg, NOW), /^일정 등록 안 함/, `부정어를 차단해야 한다: ${neg}`);
  }
  const G = (title, a, b) => `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title).replace('(', '%28').replace(')', '%29')}&dates=${a}/${b}`;
  const PERSONAL = [
    '',
    '내 캘린더에 넣기(로그인 없이 한 번 누르면 됩니다)',
    `- LH 서울 26년 4차 청년 매입임대 청약 신청: [구글 캘린더에 넣기](${G('[집톡] LH 서울 26년 4차 청년 매입임대 청약 신청', '20261214T010000Z', '20261216T070000Z')}) | [휴대폰이나 PC 캘린더에 넣기(.ics)](https://ziptalk-cal.vercel.app/ics?n=LH-SEOUL-2026-4)`,
    `- LH 서울 26년 4차 기숙사형 청년주택 청약 신청: [구글 캘린더에 넣기](${G('[집톡] LH 서울 26년 4차 기숙사형 청년주택 청약 신청', '20261214T010000Z', '20261216T070000Z')}) | [휴대폰이나 PC 캘린더에 넣기(.ics)](https://ziptalk-cal.vercel.app/ics?n=LH-SEOUL-2026-4-DORM)`,
    `- SH 마곡 이음스테이(도전숙) 이메일 신청 마감일: [구글 캘린더에 넣기](${G('[집톡] SH 마곡 이음스테이(도전숙) 이메일 신청 마감일', '20261218T000000Z', '20261218T090000Z')}) | [휴대폰이나 PC 캘린더에 넣기(.ics)](https://ziptalk-cal.vercel.app/ics?n=SH-MAGOK-2026-DOJEON)`,
  ];
  const W = ['[집톡] LH 서울 26년 4차 청년 매입임대 청약 신청, 2026-12-14 10:00부터 2026-12-16 16:00까지', '[집톡] LH 서울 26년 4차 기숙사형 청년주택 청약 신청, 2026-12-14 10:00부터 2026-12-16 16:00까지', '[집톡] SH 마곡 이음스테이(도전숙) 이메일 신청 마감일, 2026-12-18 09:00부터 2026-12-18 18:00까지'];
  const HEAD = '집톡 팀 카카오 계정의 톡캘린더(PlayMCP 톡캘린더 도구)';
  // 처음: 이미 있는 LH 일정 하나는 두고 나머지 둘만 등록한다
  calendarText = '## 일정\n- [집톡] LH 서울 26년 4차 청년 매입임대 청약 신청';
  assert.equal(await schedule('네, 일정 등록 확인!', NOW), [HEAD, `- 이미 등록되어 있습니다: ${W[0]}`, `- 등록했습니다: ${W[1]}`, `- 등록했습니다: ${W[2]}`, ...PERSONAL].join('\n'));
  assert.equal(created.length, 2, '없는 일정 둘만 등록한다');
  // 다시 보내면 셋 다 이미 있음, 등록 없음
  const ALL = [HEAD, ...W.map((w) => `- 이미 등록되어 있습니다: ${w}`), ...PERSONAL].join('\n');
  for (const ok of ['일정등록확인', '"일정 등록 확인" 부탁드립니다.', '일정 등록 확인해 주세요', '예 일정 등록 확인', '안녕하세요, 일정 등록 확인 부탁드려요', '신청 기간 안에 알림 받게 일정 등록 확인', '일정 등록 확인 안내대로 보냅니다', '일정 등록 확인. 편안하게 알림 받고 싶어요', '목록이 아니라 일정 등록 확인']) {
    assert.equal(await schedule(ok, NOW), ALL, `확인 문구로 봐야 한다: ${ok}`);
  }
  assert.equal(created.length, 2, '같은 일정은 다시 등록하지 않는다');
  // 조회가 실패하면 등록하지 않는다
  const saved = calendarText; calendarText = '오류: 조회할 수 없습니다';
  assert.match(await schedule('일정 등록 확인', NOW), /^집톡 팀 카카오 계정의 톡캘린더\(PlayMCP 톡캘린더 도구\)\n팀 톡캘린더 등록 실패: 톡캘린더 서버가 응답하지 않았습니다\.\n\n내 캘린더에 넣기/);
  assert.equal(created.length, 2); calendarText = saved;
  // 잠겨 있으면 등록하지 않는다
  await store.cmd('SET', 'playmcp:calendar:lock', 'other', 'NX', 'EX', '30');
  assert.match(await schedule('일정 등록 확인', NOW), /\n팀 톡캘린더 등록 중입니다/); await store.cmd('DEL', 'playmcp:calendar:lock');
  const later = await schedule('일정 등록 확인', Date.parse('2026-12-17T09:00:00+09:00'));
  assert.equal(later.split('\n').filter((l) => l.startsWith('- ')).length, 2, 'LH 접수가 끝나면 도전숙만 남는다(팀 줄 하나, 내 캘린더 줄 하나)');
  assert.match(later, /n=SH-MAGOK-2026-DOJEON\)$/);
  assert.equal(await schedule('일정 등록 확인', Date.parse('2026-12-18T18:00:01+09:00')), '일정 등록 안 함: 집톡이 점검하는 공고의 접수 일정이 모두 끝났습니다.');
  assert.equal(created.length, 2);
  assert.doesNotMatch(ALL, /\]\([^)\s]*\([^)\s]*\)/, '링크 주소 안에 괄호가 남으면 마크다운 링크가 끊긴다');

  // 5. LH 공고 조회: 공백 정규화, 정정공고 최신 상태/마감일 우선, 규칙표 v2 경고, 동시 요청 중복 제거, 우선순위 정렬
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
  // 도전숙: 상태는 공고문 일정과 시각으로, 정정 여부는 SH 게시판으로. 게시판이 실패해도 상태 줄은 나온다
  const DJ = 'SH-MAGOK-2026-DOJEON';
  boardStatus = 503;
  assert.equal(await noticeStatus(`공고: ${DJ}`, T0), 'SH 공고 조회: 접수중, 게시 2026. 12. 7., 마감 2026. 12. 18. 18:00, 정정공고 확인 못 함 (공고문 일정 기준, SH 인터넷청약 공고 게시판 조회 실패. 판정에는 영향이 없습니다)');
  assert.equal(lhCalls.length, 0, '도전숙은 LH API를 부르지 않는다');
  boardStatus = 200;
  const tr = (seq, title, date) => `<tr><td>1</td><td class="txtL"><a href="#" onclick="getDetailView('${seq}'); return false;"><span class="new">NEW</span> ${title}</a></td><td>부서</td><td>${date}</td><td>10</td></tr>`;
  boardHtml = `<table><thead><tr><th>번호</th><th>제목</th></tr></thead><tbody>${[
    tr('314829', '2026년 1차 청년안심주택(2026. 3. 31. 공고) 예비3차 당첨자 발표', '2026-12-11'),
    tr('314336', '[청년형] 특화형 매입임대주택(금천구) 입주자 모집 공고(운영기관 : 사단법인 가치있는누림)', '2026-12-04'),
    tr('314237', '마곡 이음스테이(도전숙) 입주자 모집 공고', '2026-12-07'),
    tr('314420', '행복주택 계약결과 알림', '2026-12-04'),
    tr('300001', '청년 매입임대 입주자 모집 공고', '2026-08-01'),
    tr('314700', '[청년형] 매입임대주택(강동구) 입주자 모집 공고', '2026-12-10'),
  ].join('')}</tbody></table>`;
  searchHtml = [
    tr('314237', '마곡 이음스테이(도전숙) 입주자 모집 공고', '2026-12-07'),
    tr('313001', '마곡 도전숙(2026.5.4. 공고) 예비2차 당첨자 발표 일정 변경', '2026-12-08'),
    tr('312000', '2026년 마곡 도전숙 예비1차 당첨자 발표', '2026-11-06'),
    tr('313500', '도봉구 도전숙 입주자 모집 공고 정정', '2026-12-09'),
    tr('311000', '마곡 도전숙 입주자 모집 공고 정정', '2026-10-01'),
  ].join('');
  const djT = Date.parse('2026-12-11T18:20:00+09:00');
  assert.equal(await noticeStatus(DJ, djT), 'SH 공고 조회: 접수중, 게시 2026. 12. 7., 마감 2026. 12. 18. 18:00, 정정공고 표시 없음 (공고문 일정 기준, SH 인터넷청약 공고 게시판 2026-12-11 18:20 조회)');
  assert.match(await noticeStatus(DJ, Date.parse('2026-12-18T18:01:00+09:00')), /^SH 공고 조회: 접수마감,/);
  searchHtml += tr('314999', '[정정] 마곡 이음스테이(도전숙) 입주자 모집 공고 접수기간 연장', '2026-12-12');
  assert.match(await noticeStatus(DJ, djT + 11 * MIN), /정정공고 표시 있음 .+\n주의: '\[정정\] 마곡 이음스테이\(도전숙\) 입주자 모집 공고 접수기간 연장' 글이 올라와 있습니다\./);
  assert.ok(boardCalls.some((u) => u.includes('srchWord=%EB%8F%84%EC%A0%84%EC%88%99')), '정정 공고는 제목 검색으로 본다');

  // in-flight deduplication for lhNotices
  lhBody = lhJson([MINE, DORM, CLOSED]);
  lhDelay = 30;
  const [st1, st2, st3] = await Promise.all([noticeStatus(ID, T0), noticeStatus(ID, T0), openNotices(T0)]);
  lhDelay = 0;
  assert.equal(lhCalls.length, 1, '동시 LH 조회는 1회만 호출되어야 한다');
  assert.equal(st1, 'LH 공고 조회: 공고중, 게시 2026. 12. 3., 마감 2026. 12. 16., 정정공고 표시 없음 (LH 분양임대공고문 조회 API, 2026-12-09 03:15 조회)');
  assert.equal(st2, st1);
  assert.match(st3, /^지금 공고 중인 LH 청년 관련 공고 2건/);
  const sent = new URL(lhCalls[0]).searchParams; // 조회 조건은 고정이고 사용자 입력이 들어가지 않는다
  assert.deepEqual(Object.fromEntries(sent), { serviceKey: 'k+y/=', PG_SZ: '100', PAGE: '1', PAN_NM: '청년', PAN_ST_DT: '20260811', PAN_ED_DT: '20261210' });
  assert.equal(await openNotices(T0 + 4 * MIN), [
    '지금 공고 중인 LH 청년 관련 공고 2건 (LH 분양임대공고문 조회 API, 2026-12-09 03:15 조회)',
    '- [서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고 | 서울특별시 | 공고중 | 마감 2026. 12. 16. | 집톡 점검 대상',
    '  https://apply.lh.or.kr/a',
    '- [서울지역본부] 26년 4차 기숙사형 청년주택 예비입주자 모집 공고 | 서울특별시 | 공고중 | 마감 2026. 12. 16. | 집톡 점검 대상',
    '  https://apply.lh.or.kr/b',
  ].join('\n'));
  assert.equal(lhCalls.length, 1); // 5분 안에는 다시 부르지 않는다

  // 별도 정정공고 행이 있으면 정정공고 행의 최신 상태/마감일을 우선하고, 공백 변형도 매칭하며, 규칙표 v2 경고를 붙인다
  lhBody = lhJson([
    row({ ...MINE, PAN_ID: '9', PAN_NM: '[정정공고][서울지역본부]  26년  4차  청년  매입임대주택 예비입주자 모집공고', PAN_SS: '정정공고중', PAN_NT_ST_DT: '2026.12.08', CLSG_DT: '2026.12.20' }),
    MINE,
    DORM,
  ]);
  assert.equal(
    await noticeStatus(ID, T0 + 6 * MIN),
    'LH 공고 조회: 정정공고중, 게시 2026. 12. 8., 마감 2026. 12. 20., 정정공고 표시 있음 (LH 분양임대공고문 조회 API, 2026-12-09 03:21 조회)\n주의: 정정공고가 올라와 있습니다. 규칙표 v2는 2026. 12. 3. 공고 기준이므로 LH청약플러스에서 정정 내용을 확인하세요.',
  );
  assert.equal(lhCalls.length, 2);

  // 원래 공고 줄이 사라지고 정정공고만 다른 공고 ID로 남아도 이름으로 찾는다
  lhBody = lhJson([row({ PAN_ID: '9', PAN_NM: '[정정공고][서울지역본부] 26년 4차 청년 매입임대주택 예비입주자 모집공고', PAN_NT_ST_DT: '2026.12.10', PAN_SS: '접수중' }), DORM]);
  assert.match(await noticeStatus(ID, T0 + 12 * MIN), /^LH 공고 조회: 접수중, 게시 2026\. 12\. 10\., 마감 2026\. 12\. 16\., 정정공고 표시 있음 \(LH 분양임대공고문 조회 API, 2026-12-09 03:27 조회\)\n주의: 정정공고가 올라와 있습니다\. 규칙표 v2는/);
  // 기숙사형 공고는 기숙사형 줄만 본다. 식별자가 청년 매입임대 식별자를 품고 있어도 섞이지 않는다
  assert.equal(await noticeStatus('공고: LH-SEOUL-2026-4-DORM', T0 + 12 * MIN), 'LH 공고 조회: 공고중, 게시 2026. 12. 3., 마감 2026. 12. 16., 정정공고 표시 없음 (LH 분양임대공고문 조회 API, 2026-12-09 03:27 조회)');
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
  // 열린 공고가 다섯 건을 넘으면 집톡 점검 대상과 서울 공고를 우선 정렬해 다섯 건을 보여 준다
  lhBody = lhJson([
    row({ PAN_ID: '71', PAN_NM: '부산 청년 공고 1', CNP_CD_NM: '부산광역시', PAN_SS: '공고중' }),
    row({ PAN_ID: '72', PAN_NM: '대전 청년 공고 2', CNP_CD_NM: '대전광역시', PAN_SS: '접수중' }),
    row({ PAN_ID: '73', PAN_NM: '대구 청년 공고 3', CNP_CD_NM: '대구광역시', PAN_SS: '공고중' }),
    row({ PAN_ID: '74', PAN_NM: '광주 청년 공고 4', CNP_CD_NM: '광주광역시', PAN_SS: '접수중' }),
    row({ PAN_ID: '75', PAN_NM: '인천 청년 공고 5', CNP_CD_NM: '인천광역시', PAN_SS: '공고중' }),
    row({ PAN_ID: '76', PAN_NM: '서울 기타 청년 공고', CNP_CD_NM: '서울특별시', PAN_SS: '공고중' }),
    MINE,
  ]);
  const many = (await openNotices(T0 + 80 * MIN)).split('\n');
  assert.equal(many[0], '지금 공고 중인 LH 청년 관련 공고 7건 (LH 분양임대공고문 조회 API, 2026-12-09 04:35 조회)');
  assert.match(many[1], /집톡 점검 대상$/, '집톡 점검 대상이 가장 먼저 나와야 한다');
  assert.match(many[3], /서울 기타 청년 공고/, '서울 공고가 타 지역보다 먼저 나와야 한다');
  assert.equal(many.length, 13); assert.equal(many[11], ''); assert.equal(many[12], '나머지 2건은 LH청약플러스(https://apply.lh.or.kr)에서 볼 수 있습니다.');

  // 6. SH 공급계획: 동시 요청 중복 제거, 24시간 stale 상한
  lhBody = lhJson([MINE]);
  shStatus = 503;
  boardStatus = 503;
  assert.match(await notices(T0 + 90 * MIN + 7 * 3600000), /^지금 공고 중인 LH 청년 관련 공고 1건 [\s\S]+\n\nSH 청년 관련 모집 공고 \(SH 인터넷청약 공고 게시판 조회 실패, 집톡 점검 공고만 표시\)\n- 마곡 이음스테이\(도전숙\) 입주자 모집 공고 \| [^\n]+ \| 집톡 점검 대상\n  https:\/\/www\.i-sh\.co\.kr\/[^\n]+seq=314237\n\nSH 청년안심주택 공급계획은 지금 조회하지 못했습니다\.\n\nSH 모집공고는 /);
  boardStatus = 200;
  shStatus = 200;
  const sh = (site, units, month) => ({ 단지명: site, 소재지: site.split(' ')[0], 공급호수: units, '공급(예정)월': month });
  shBody = { data: [sh('광진구 구의동 683', 85, 3), sh('성북구 석관동 173-1', 62, 12), sh('서초구 서초동 1676-4', 63, 12)] };
  const shCallsBeforeDedup = shCalls.length;
  shDelay = 30;
  const [n1, n2] = await Promise.all([notices(T0 + 91 * MIN), notices(T0 + 91 * MIN)]);
  shDelay = 0;
  assert.equal(shCalls.length, shCallsBeforeDedup + 1, '동시 SH 조회는 1회만 호출되어야 한다');
  assert.equal(n1, n2);
  assert.equal(n1.split('\n\n').slice(1).join('\n\n'), [
    'SH 청년 관련 모집 공고 (SH 인터넷청약 공고 게시판, 2026-12-09 04:46 조회)',
    '- 마곡 이음스테이(도전숙) 입주자 모집 공고 | 게시 2026. 12. 7. | 접수중, 마감 2026. 12. 18. 18:00 | 집톡 점검 대상',
    '  https://www.i-sh.co.kr/app/lay2/program/S48T1581C563/www/brd/m_247/view.do?multi_itm_seq=2&seq=314237',
    '- [청년형] 매입임대주택(강동구) 입주자 모집 공고 | 게시 2026. 12. 10. | 접수 기간은 공고문에서 확인',
    '  https://www.i-sh.co.kr/app/lay2/program/S48T1581C563/www/brd/m_247/view.do?multi_itm_seq=2&seq=314700',
    '',
    'SH 청년안심주택 공급 예정 단지 2곳 (서울주택도시개발공사 공급계획 2026. 9. 1. 기준, 공공데이터포털, 2026-12-09 04:46 조회)',
    '- 12월 | 성북구 석관동 173-1 | 62호',
    '- 12월 | 서초구 서초동 1676-4 | 63호',
    '',
    'SH 모집공고는 SH 인터넷청약(https://www.i-sh.co.kr)과 청년안심주택 누리집(https://soco.seoul.go.kr/youth/main/main.do)에서 확인해 주세요. 집톡이 점검하는 SH 공고는 마곡 이음스테이(도전숙) 한 건입니다.',
  ].join('\n'));
  assert.deepEqual(Object.fromEntries(new URL(shCalls.at(-1)).searchParams), { page: '1', perPage: '100', returnType: 'JSON', serviceKey: 'k+y/=' });
  shStatus = 503; // 24시간 안에는 조회가 실패해도 지난 결과를 쓴다
  assert.match(await notices(T0 + 200 * MIN), /공급 예정 단지 2곳 .+04:46 조회/);
  // 24시간이 지나면 stale SH 캐시를 쓰지 않고 실패 안내를 돌려준다
  assert.match(await notices(T0 + 91 * MIN + 25 * 3600000), /SH 청년안심주택 공급계획은 지금 조회하지 못했습니다\.\n\nSH 모집공고는 /);
  shStatus = 200;
  // T0 + 91 * MIN 시점의 SH 캐시는 유지 중(shCache.at = T0 + 91 * MIN)
  const shCount = shCalls.length;

  // 7. 주택군 추천: 일반 HOUSING, 동점 호수 정렬(기숙사형은 거리순), 실제 geocoded SH 건수, DORM 성별 필터, 1분 미만/초 단위, KAIST 유지, 경로 없음이면 두 번째 출발점
  assert.equal(HOUSING.length, 60); assert.equal(HOUSING.reduce((t, h) => t + h.n, 0), 193); assert.equal(HOUSING.filter((h) => h.women).length, 4);
  upstream = [];
  assert.match(await recommend('미입력', T0), /^통근 기준 주택군 추천 안 함: .+주택군 60곳/); assert.equal(upstream.length, 0);
  const KU = { lat: 37.589526, lng: 127.032318 }; // 고려대학교 서울캠퍼스
  const mins = {
    '제기동 케이유글로벌하우스 오피스텔': '12분',
    '종암동 해밀하우스': '17분',
    '성북구 석관동 173-1': '31분',
  };
  const asked = [];
  let expectedDest = '고려대';
  toolText = ({ origin, destination }) => {
    asked.push(origin);
    if (expectedDest) assert.equal(destination, expectedDest);
    const p = [...HOUSING, ...DORM_HOUSING].find((h) => h.q === origin) ?? (origin === '성북구 석관동 173-1' ? { lat: 37.61246, lng: 127.06083 } : null);
    if (!p) return 'Origin location not found.';
    const at = origin === '용두동 LOFT129아파트' ? { lat: p.lat + 0.01, lng: p.lng } : p; // 카카오맵이 다른 곳으로 알아들은 경우
    return `대중교통 길찾기 결과입니다.\n- 출발지: ${origin}\n- 도착지: 고려대학교 서울캠퍼스\n- 총 거리: 2.0km\n- 소요시간: ${mins[origin] ?? '1시간 5분'}\n- 상세 경로는 [카카오맵](https://m.map.kakao.com/scheme/route?sn=a&en=b&sp=${at.lat},${at.lng}&ep=${KU.lat},${KU.lng}&by=PUBLICTRANSIT)을 통해 확인하세요.`;
  };
  const rec = (await recommend(' 고려대 ', T0 + 91 * MIN)).split('\n\n');
  assert.equal(rec[0], '통근 기준 주택군 추천: 고려대학교 서울캠퍼스까지 대중교통이 빠른 순 (카카오맵, 2026-12-09 04:46 조회, 조회 시각에 따라 달라짐)');
  assert.equal(rec[1].split('\n')[0], '1위 동대문제기동(케이유글로벌하우스) | 대중교통 12분, 2.0km | 1호 | 전용 26.7㎡ | 월임대료 1순위 35.7만 원, 2·3순위 43.7만 원');
  assert.match(rec[1].split('\n')[1], /^동대문구 안암로 98 \| 경로 보기: https:\/\/m\.map\.kakao\.com\//);
  // 동점(1시간 5분)일 때 직선거리가 더 가까운 1호 주택군(성북동선동3가 등)보다 공급 호수가 많은 주택군(성북동소문동7가 2호)이 먼저 온다
  assert.match(rec[2], /^2위 성북동소문동7가\(프레브\) \| 대중교통 1시간 5분, 2\.0km \| 2호/);
  assert.match(rec[3], /^3위 /);
  assert.equal(rec[4].split('\n')[0], '여성만 신청할 수 있는 주택군: 성북종암동(해밀하우스)(여성전용) | 대중교통 17분, 2.0km | 3호 | 전용 45.3-56.5㎡ | 월임대료 1순위 54.4-69.9만 원, 2·3순위 66.8-86.1만 원');
  assert.match(rec[5], /^고른 방법: 공급주택목록\(2026\. 12\. 3\. 공고 첨부\)의 주택군 60곳 가운데 도착지와 직선거리가 가까운 6곳의 대중교통 시간을 조회했습니다\. 주택군은 한 곳만 신청할 수 있습니다\(공고문 1쪽\)\./);
  // 실제 upcoming + geocoded SH 단지 수(1곳)를 표시한다
  assert.equal(rec[6], '참고: SH 청년안심주택 공급 예정 단지 가운데 위치를 확인한 1곳에서 가장 가까운 곳은 성북구 석관동 173-1(12월 예정, 62호)이고 대중교통 31분입니다. (서울주택도시개발공사 공급계획 2026. 9. 1. 기준, 공공데이터포털)');
  assert.equal(rec.length, 7);
  assert.ok(!rec.join(' ').includes('LOFT129'), '좌표가 다르게 나온 주택군은 빼야 한다');
  assert.ok(asked.length <= 8 && new Set(asked).size === asked.length, `길찾기 호출은 처음 한 번, 후보 여섯 곳, SH 한 곳을 넘지 않는다: ${asked.length}`);
  assert.equal(shCalls.length, shCount); // SH 계획은 받아 둔 것을 쓴다

  // 기숙사형(성별 미지정): 공용(층별)만 Top 3, 여성전용/남성전용은 아래 별도 줄, DORM_SEEDS 사용 및 재사용
  assert.equal(DORM_HOUSING.length, 14); assert.equal(DORM_HOUSING.reduce((t, h) => t + h.n, 0), 46);
  assert.match(await recommend('LH-SEOUL-2026-4-DORM\n미입력', T0), /^통근 기준 주택군 추천 안 함: .+주택군 14곳/);
  asked.length = 0;
  assert.equal(await recommend('OTHER\n미입력', T0), '통근 기준 주택군 추천 안 함: 집톡이 점검하는 공고가 아닙니다.');
  assert.equal(await recommend('OTHER\n강남역', T0), '통근 기준 주택군 추천 안 함: 집톡이 점검하는 공고가 아닙니다.');
  assert.equal(asked.length, 0, '범위 밖 공고는 카카오맵을 부르지 않는다');
  mins['청량리동 에이플러스청량'] = '15분';
  mins['휘경동 노블'] = '14분';
  mins['장안동 케이타워'] = '18분';
  asked.length = 0;
  const drec = (await recommend('LH-SEOUL-2026-4-DORM\n고려대', T0 + 91 * MIN)).split('\n\n');
  // 성별을 모르면 성별용도와 상관없이 가까운 5곳을 조회해 빠른 순으로 적고, 줄마다 성별용도를 적는다(1.0.5와 같음)
  assert.equal(drec[0], '통근 기준 주택군 추천: 고려대학교 서울캠퍼스까지 대중교통이 빠른 순 (카카오맵, 2026-12-09 04:46 조회, 조회 시각에 따라 달라짐)');
  assert.equal(drec[1].split('\n')[0], '1위 동대문휘경동(노블) | 대중교통 14분, 2.0km | 3호 | 여성전용 | 전용 14-17.4㎡ | 월임대료 30.8-37.7만 원');
  assert.match(drec[1].split('\n')[1], /^동대문구 망우로 91 \| 경로 보기: /);
  assert.equal(drec[2].split('\n')[0], '2위 동대문청량리동(에이플러스청량) | 대중교통 15분, 2.0km | 3호 | 남성전용과 여성전용(층별) | 전용 15.1-17.4㎡ | 월임대료 22.7-26.7만 원');
  assert.match(drec[3], /^3위 동대문장안동\(케이타워\) \| 대중교통 18분.+\| 4호 \| 남성전용 \|/);
  assert.match(drec[4], /^고른 방법: 기숙사형 청년주택 공급주택목록\(2026\. 12\. 3\. 공고 첨부\)의 주택군 14곳 가운데 도착지와 직선거리가 가까운 5곳의 대중교통 시간을 조회했습니다\. 주택군은 한 곳만.+성별용도.+임대보증금은 60만 원/);
  assert.match(drec[5], /^참고: SH 청년안심주택/);
  assert.equal(drec.length, 6);
  assert.ok(!drec.join('\n').includes('신청할 수 있는 주택군:'), '성별을 모르는 기숙사형은 성별 전용 줄을 따로 두지 않는다');
  assert.ok(asked.every((q) => !HOUSING.some((h) => h.q === q)), '기숙사형 추천은 DORM_SEEDS를 써서 청년 매입임대 주택군을 전혀 조회하지 않는다');
  assert.equal(new Set(asked).size, asked.length, 'DORM seed가 중복 조회되지 않고 재사용되어야 한다');

  // 기숙사형 + 남성(CRLF 3번째 줄): 여성전용 제외, 남성전용 + 층별공용으로 Top 3 구성
  const drecMale = (await recommend('LH-SEOUL-2026-4-DORM\r\n고려대\r\n남성', T0 + 91 * MIN)).split('\n\n');
  assert.match(drecMale[1], /^1위 동대문청량리동\(에이플러스청량\)/);
  assert.match(drecMale[2], /^2위 동대문장안동\(케이타워\) \| 대중교통 18분.+남성전용/);
  assert.ok(!drecMale.join('\n').includes('여성전용 |'), '남성 선택 시 여성전용 주택군이 나오면 안 된다');
  assert.ok(!drecMale.join('\n').includes('여성만 신청할 수 있는 주택군:'));

  // 기숙사형 + 여성(gender 인자): 남성전용 제외, 여성전용 + 층별공용으로 Top 3 구성
  const drecFemale = (await recommend('LH-SEOUL-2026-4-DORM\n고려대', T0 + 91 * MIN, '여성')).split('\n\n');
  assert.match(drecFemale[1], /^1위 동대문휘경동\(노블\) \| 대중교통 14분.+여성전용/);
  assert.match(drecFemale[2], /^2위 동대문청량리동\(에이플러스청량\)/);
  assert.ok(!drecFemale.join('\n').includes('남성전용 |'), '여성 선택 시 남성전용 주택군이 나오면 안 된다');
  assert.ok(!drecFemale.join('\n').includes('남성만 신청할 수 있는 주택군:'));

  // 일반 HOUSING + 남성/여성
  const hMale = (await recommend('고려대', T0 + 91 * MIN, '남성')).split('\n\n');
  assert.ok(!hMale.join('\n').includes('여성전용'), '일반 HOUSING 남성 선택 시 여성전용을 제외해야 한다');
  const hFemale = (await recommend('고려대', T0 + 91 * MIN, '여성')).split('\n\n');
  assert.match(hFemale[2], /^2위 성북종암동\(해밀하우스\)\(여성전용\) \| 대중교통 17분/, '일반 HOUSING 여성 선택 시 여성전용이 Top 3에 직접 포함된다');

  // 성별 전용 주택군만 조회에 성공한 경우: 공용 주택군은 출발지 좌표를 어긋나게 만들어 모두 탈락시킨다
  expectedDest = '성별전용테스트';
  toolText = ({ origin }) => {
    const p = [...DORM_HOUSING, ...HOUSING].find((h) => h.q === origin);
    if (!p) return 'Origin location not found.';
    const women = p.sex === '여성전용' || Boolean(p.women);
    const single = women || p.sex === '남성전용';
    const spLat = single ? p.lat : p.lat + 0.05;
    return `대중교통 길찾기 결과입니다.\n- 출발지: ${origin}\n- 도착지: 성별전용테스트\n- 총 거리: 1.0km\n- 소요시간: ${women ? '1분 미만' : '45초'}\n- 링크: https://m.map.kakao.com/scheme/route?sp=${spLat},${p.lng}&ep=${KU.lat},${KU.lng}`;
  };
  // 기숙사형은 성별을 몰라도 성별 전용 주택군을 순위에 그대로 넣는다(같은 시간이면 호수와 상관없이 직선거리가 가까운 곳이 앞)
  const onlyGender = (await recommend('LH-SEOUL-2026-4-DORM\n성별전용테스트', T0 + 120 * MIN)).split('\n\n');
  assert.match(onlyGender[0], /^통근 기준 주택군 추천: 성별전용테스트까지 대중교통이 빠른 순/);
  assert.match(onlyGender[1], /^1위 동대문휘경동\(노블\) \| 대중교통 1분 미만.+\| 3호 \| 여성전용/);
  assert.match(onlyGender[2], /^2위 동대문장안동\(케이타워\) \| 대중교통 45초.+\| 4호 \| 남성전용/);
  // 청년 매입임대는 여성전용 주택군만 성공하면 빈 순위 없이 따로 적는 줄만 낸다
  const onlyWomen = (await recommend('성별전용테스트', T0 + 120 * MIN)).split('\n\n');
  assert.match(onlyWomen[0], /^통근 기준 주택군 추천: 성별전용테스트 기준 성별 전용 주택군만 조회됨/);
  assert.ok(!onlyWomen.some((l) => /^1위 /.test(l)), '공용 주택군이 모두 실패하면 1위 줄이 없어야 한다');
  assert.match(onlyWomen[1], /^여성만 신청할 수 있는 주택군: .+1분 미만/);

  // 첫 줄이 유효 공고 식별자가 아닌 대문자(KAIST\n서울캠퍼스)는 잘라내지 않고 그대로 목적지로 보낸다
  expectedDest = 'KAIST 서울캠퍼스';
  toolText = ({ origin, destination }) => {
    assert.equal(destination, 'KAIST 서울캠퍼스');
    const p = HOUSING.find((h) => h.q === origin) ?? { lat: KU.lat, lng: KU.lng };
    return `대중교통 길찾기 결과입니다.\n- 출발지: ${origin}\n- 도착지: KAIST 서울캠퍼스\n- 총 거리: 2.0km\n- 소요시간: 20분\n- 링크: https://m.map.kakao.com/scheme/route?sp=${p.lat},${p.lng}&ep=${KU.lat},${KU.lng}`;
  };
  assert.match(await recommend('KAIST\n서울캠퍼스', T0 + 120 * MIN), /KAIST 서울캠퍼스까지 대중교통이 빠른 순/);

  // 청년 매입임대 식별자
  expectedDest = '고려대';
  assert.match((await recommend('LH-SEOUL-2026-4\n고려대', T0 + 91 * MIN)).split('\n\n')[1], /^1위 동대문제기동\(케이유글로벌하우스\)/);

  // 도착지를 못 찾음(SEEDS[1] 재시도 없음), 경로 없음(SEEDS[1]로 한 번 더), 서버 다운
  expectedDest = null;
  toolText = 'Destination location not found.';
  upstream = [];
  assert.equal(await recommend('없는곳', T0), "통근 기준 주택군 추천 실패: 카카오맵에서 '없는곳'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.");
  assert.equal(upstream.length, 1);

  toolText = '경로가 없습니다';
  upstream = [];
  assert.equal(await recommend('제주도', T0), "통근 기준 주택군 추천 실패: 카카오맵에서 '제주도'까지 가는 대중교통 경로를 찾지 못했습니다.");
  assert.equal(upstream.length, 2, '경로 없음은 출발지 탓일 수 있으므로 1km 넘게 떨어진 SEEDS[1]로 한 번 더 확인한다');

  upstreamStatus = 503;
  assert.equal(await recommend('고려대', T0), '통근 기준 주택군 추천 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.');
  upstreamStatus = 200; toolText = '';
  assert.doesNotMatch(await notices(Date.parse('2027-01-05T10:00:00+09:00')), /공급 예정 단지|도전숙\) 입주자 모집 공고 \|/); // 해가 바뀌면 지난 계획은 붙이지 않고, 접수가 끝난 도전숙도 뺀다

  // 7-2. 도전숙: 주택군 추천 대신 그 건물에서 통근할 곳까지의 시간
  assert.equal(await recommend('SH-MAGOK-2026-DOJEON\n미입력', T0), '통근 시간 조회 안 함: 통근하거나 통학할 곳을 학교, 직장, 역 이름으로 적으면 마곡 이음스테이(도전숙)에서 걸리는 대중교통 시간을 알려 드립니다.');
  toolText = ({ origin }) => `대중교통 길찾기 결과입니다.\n- 출발지: 마곡도전숙아파트\n- 도착지: 마곡나루역 9호선\n- 총 거리: 1.9km\n- 소요시간: 12분\n- 상세 경로는 [카카오맵](https://m.map.kakao.com/scheme/route?sn=a&en=b&sp=${origin === '마곡 이음스테이' ? '37.5672098927036,126.838848679255' : '37.6,127.0'}&ep=37.5667126094974,126.827420928424&by=PUBLICTRANSIT)을 통해 확인하세요.`;
  assert.equal(await recommend('SH-MAGOK-2026-DOJEON\n마곡나루역\n여성', T0), [
    '통근 시간: 마곡 이음스테이(도전숙) → 마곡나루역 9호선: 대중교통 12분, 1.9km (카카오맵, 2026-12-09 03:15 조회, 조회 시각에 따라 달라짐)',
    '서울특별시 강서구 마곡동로8길 33(9호선 양천향교역 8번 출구 도보 5분) | 경로 보기: https://m.map.kakao.com/scheme/route?sn=a&en=b&sp=37.567209,126.838848&ep=37.566712,126.827420&by=PUBLICTRANSIT',
  ].join('\n\n'));
  toolText = 'Destination location not found.';
  assert.equal(await recommend('SH-MAGOK-2026-DOJEON\n없는곳2', T0), "통근 시간 조회 실패: 카카오맵에서 '없는곳2'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.");
  toolText = '';

  // 8. 요청 처리 (timingSafeEqual, -32603 예외 안전 처리, 도구 스키마 하위 호환성)
  const call = (rpc, key = 'local-test-key') => POST(new Request('http://x/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(rpc),
  }));
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong')).status, 401);
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'local-test-keX')).status, 401); // 같은 길이 오답
  // 키를 두지 않은 배포(플랫폼 안)에서는 헤더 없이 받는다
  delete process.env.MCP_API_KEY;
  assert.equal((await POST(new Request('http://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }))).status, 200);
  process.env.MCP_API_KEY = 'local-test-key';
  assert.equal((await (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json()).result.protocolVersion, '2025-11-25');
  assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const listedTools = (await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools;
  assert.deepEqual(listedTools.map((t) => t.name), ['KakaoMap-GetPublicTransitDirections', 'KakaotalkCal-CreateEvent', 'LH-GetNoticeStatus', 'LH-ListOpenNotices', 'LH-RecommendHousingByCommute']);
  assert.deepEqual(listedTools[4].inputSchema.required, ['destination']);
  assert.deepEqual(Object.keys(listedTools[4].inputSchema.properties), ['destination', 'gender']);
  assert.match((await (await call({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'LH-RecommendHousingByCommute', arguments: { destination: '미입력' } } })).json()).result.content[0].text, /^통근 기준 주택군 추천 안 함/);
  toolText = ({ origin }) => {
    const p = DORM_HOUSING.find((h) => h.q === origin) ?? { lat: KU.lat, lng: KU.lng };
    return `대중교통 길찾기 결과입니다.\n- 출발지: ${origin}\n- 도착지: 고려대학교\n- 총 거리: 2.0km\n- 소요시간: ${p.sex === '남성전용' ? '11분' : '20분'}\n- 링크: https://m.map.kakao.com/scheme/route?sp=${p.lat},${p.lng}&ep=${KU.lat},${KU.lng}`;
  };
  const rpcDormMale = (await (await call({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'LH-RecommendHousingByCommute', arguments: { destination: 'LH-SEOUL-2026-4-DORM\n고려대', gender: '남성' } } })).json()).result.content[0].text;
  assert.match(rpcDormMale, /1위 .+ \| 대중교통 11분.+남성전용/);
  assert.ok(!rpcDormMale.includes('여성전용 |'), 'tools/call gender=남성 전달 시 여성전용이 제외되어야 한다');
  toolText = '';
  assert.deepEqual(Object.keys(listedTools[1].inputSchema.properties), ['confirm']);
  assert.match((await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'KakaotalkCal-GetEvent', arguments: {} } })).json()).error.message, /Unknown tool/);
  assert.match((await (await call({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'KakaotalkCal-CreateEvent', arguments: {} } })).json()).result.content[0].text, /^일정 등록 안 함/);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'KakaoMap-GetPublicTransitDirections', arguments: { origin: '미입력', destination: '미입력' } } })).json()).result.content[0].text, NONE);
  lhBody = lhJson([MINE]); // 도구 호출로도 같은 문장이 나온다(실제 시각 기준이라 새로 조회한다)
  assert.match((await (await call({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'LH-GetNoticeStatus', arguments: { notice: ID } } })).json()).result.content[0].text, /^LH 공고 조회: 공고중, 게시 2026\. 12\. 3\., 마감 2026\. 12\. 16\., 정정공고 표시 없음/);
  assert.match((await (await call({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'LH-ListOpenNotices', arguments: { request: '아무 글' } } })).json()).result.content[0].text, /^지금 공고 중인 LH 청년 관련 공고 1건/);
  assert.equal((await (await call({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).json()).error.code, -32601);
  assert.equal((await GET(new Request('http://x/mcp', { headers: { 'x-api-key': 'local-test-key' } }))).status, 405);

  // tools/call 내부 예상치 못한 예외는 JSON-RPC -32603으로 반환한다
  const boomReq = {
    method: 'POST',
    headers: new Headers({ 'x-api-key': 'local-test-key' }),
    json: async () => ({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'KakaoMap-GetPublicTransitDirections', arguments: { get origin() { throw new Error('unexpected'); } } },
    }),
  };
  const boomRes = await (await POST(boomReq)).json();
  assert.equal(boomRes.error.code, -32603);

  // 9. server.js: HEAD 헬스체크 및 413 페이로드 상한 검증
  const srv = createApp();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const reqHttp = (method, path, body = null, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bufs).toString() }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
  try {
    const headHealth = await reqHttp('HEAD', '/health');
    assert.equal(headHealth.status, 200);
    assert.equal(headHealth.body, '');
    const getHealth = await reqHttp('GET', '/');
    assert.equal(getHealth.status, 200);
    assert.equal(getHealth.body, 'ok');
    const tooBig = await reqHttp('POST', '/mcp', 'x'.repeat(LIMIT + 1024), { 'content-type': 'application/json', 'x-api-key': 'local-test-key' });
    assert.equal(tooBig.status, 413);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  console.log('ok');
}
