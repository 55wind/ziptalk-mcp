// 집톡 MCP 서버 (MCP Streamable HTTP, 상태 없음). 도구 네 개를 낸다: 카카오맵 길찾기, 톡캘린더 일정 등록, LH 공고 상태 조회, LH 공고 목록 조회.
// 앞의 두 도구는 카카오 PlayMCP 게이트웨이(playmcp.kakao.com)의 도구를 대신 부른다. PlayMCP 액세스 토큰이 12시간마다
// 만료되므로 이 서버가 토큰을 갱신해 가며 부른다. 뒤의 두 도구는 공공데이터포털의 LH 분양임대공고문 조회 API(apis.data.go.kr)를
// 고정된 조건으로 부른다. 사용자가 적은 값 가운데 밖으로 나가는 것은 장소 이름 두 개뿐이고 PlayMCP로만 간다.
// 토큰 저장소(Upstash Redis)에는 토큰과 잠금만 둔다. 사용자 입력을 저장하거나 기록하지 않는다.
// 밖의 서버가 실패해도 오류 대신 "조회 실패", "등록 실패" 문장을 돌려주어 Builder 흐름이 멈추지 않게 한다.
// 환경 변수: KV_REST_API_URL, KV_REST_API_TOKEN (Upstash Redis REST), DATA_GO_KR_KEY (공공데이터포털 인증키).
// MCP_API_KEY를 두면 x-api-key 헤더를 검사한다.
const UPSTREAM = 'https://playmcp.kakao.com/mcp';
const TOKEN_URL = 'https://playauth.kakao.com/playmcp/oauth2/token';
const CLIENT_ID = 'HElMUWdVoroTsrXxezeTSemg8gXzzCKWARb5MJux8gY'; // PlayMCP 연결 가이드에 공개된 값
const PROTOCOL = '2025-06-18';
const KEY = 'playmcp:token';
const CONFIRM = '일정 등록 확인';
// 등록할 일정은 이 하나로 고정한다(공고문 6쪽의 청약 신청 기간). 호출하는 쪽이 제목이나 시각을 바꿀 수 없다.
const EVENT = { title: '[집톡] LH 서울 26년 4차 청년 매입임대 청약 신청', startAt: '2026-12-14T10:00:00', endAt: '2026-12-16T16:00:00' };
// 집톡이 점검하는 공고 하나. panId는 LH청약플러스 공고 주소와 LH 공고 조회 API의 PAN_ID에 쓰이는 값이다.
const NOTICE = { id: 'LH-SEOUL-2026-4', panId: '2015122300021160', name: '26년 4차 청년 매입임대주택', posted: '2026. 12. 3.' };
const LH_API = 'https://apis.data.go.kr/B552555/lhLeaseNoticeInfo1/lhLeaseNoticeInfo1';
const LH_SITE = 'LH청약플러스(https://apply.lh.or.kr)';
const LH_SOURCE = 'LH 분양임대공고문 조회 API';
const text = (description) => ({ type: 'string', description });
const TOOLS = [
  {
    name: 'KakaoMap-GetPublicTransitDirections',
    description: 'PlayMCP 카카오맵의 대중교통 길찾기 도구를 불러, 출발지에서 도착지까지 걸리는 시간과 거리, 카카오맵 링크를 한두 줄로 돌려준다.',
    inputSchema: { type: 'object', properties: { origin: text('출발지 장소 이름'), destination: text('도착지 장소 이름') }, required: ['origin', 'destination'] },
  },
  {
    name: 'KakaotalkCal-CreateEvent',
    description: `PlayMCP 톡캘린더의 일정 등록 도구를 불러 LH 서울 26년 4차 청년 매입임대 청약 신청 기간(${EVENT.startAt.slice(0, 16).replace('T', ' ')}부터 ${EVENT.endAt.slice(0, 16).replace('T', ' ')}까지)을 일정으로 등록한다. confirm에 "${CONFIRM}"이 들어 있을 때만 등록하고, 이미 등록되어 있으면 다시 등록하지 않는다. 결과를 한 문장으로 돌려준다.`,
    inputSchema: { type: 'object', properties: { confirm: text(`사용자가 보낸 글. "${CONFIRM}"이 들어 있어야 등록한다`) }, required: ['confirm'] },
  },
  {
    name: 'LH-GetNoticeStatus',
    description: `공공데이터포털의 ${LH_SOURCE}를 불러 LH 서울 26년 4차 청년 매입임대 공고의 지금 상태(공고중, 접수중, 접수마감), 게시일, 마감일, 정정공고 표시 여부를 한두 줄로 돌려준다. notice에 "${NOTICE.id}"가 들어 있을 때만 조회한다.`,
    inputSchema: { type: 'object', properties: { notice: text(`공고 식별자. "${NOTICE.id}"가 들어 있어야 조회한다`) }, required: ['notice'] },
  },
  {
    name: 'LH-ListOpenNotices',
    description: `공공데이터포털의 ${LH_SOURCE}를 불러 지금 공고 중이거나 접수 중인 LH 청년 관련 공고를 다섯 건까지 공고명, 지역, 상태, 마감일, 링크로 돌려준다. 조회 조건은 고정이다.`,
    inputSchema: { type: 'object', properties: { request: text('이 도구를 부르는 흐름의 글. 조회 조건으로 쓰지 않고 밖으로 보내지 않는다') }, required: ['request'] },
  },
];

// 갱신 토큰이 갱신할 때마다 바뀌므로 인스턴스 밖 저장소에 둔다.
export const store = {
  async cmd(...args) {
    const res = await fetch(process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`store ${res.status}`);
    return (await res.json()).result;
  },
};

async function refresh(token) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh, client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`refresh ${res.status}`);
  const r = await res.json();
  return { access: r.access_token, refresh: r.refresh_token ?? token.refresh, expiresAt: Date.now() + r.expires_in * 1000 };
}

// 만료 30분 전부터 갱신한다. 두 요청이 같은 갱신 토큰을 동시에 쓰면 하나가 무효가 되므로 잠금을 건다.
export async function accessToken() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const token = JSON.parse(await store.cmd('GET', KEY));
    if (token.expiresAt - Date.now() > 30 * 60 * 1000) return token.access;
    if ((await store.cmd('SET', `${KEY}:lock`, '1', 'NX', 'EX', '30')) === 'OK') {
      try {
        const next = await refresh(token);
        // 새 갱신 토큰을 저장하지 못하면 다시는 갱신할 수 없으므로 저장은 몇 번 더 시도한다.
        for (let i = 0; ; i++) {
          try { await store.cmd('SET', KEY, JSON.stringify(next)); break; } catch (e) { if (i === 3) throw e; }
        }
        return next.access;
      } finally {
        await store.cmd('DEL', `${KEY}:lock`).catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, 1500)); // 다른 요청이 갱신하는 중이면 기다렸다가 다시 읽는다
  }
  throw new Error('token unavailable');
}

// PlayMCP 게이트웨이에 세션을 열고 도구를 한 번 부른다. 결과 글을 돌려준다.
// ponytail: 호출마다 세션을 새로 연다(요청 3번). 호출이 잦아지면 세션을 저장소에 두고 재사용한다.
async function playmcp(name, args) {
  const token = await accessToken();
  const post = async (body, extra) => {
    const res = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`playmcp ${res.status}`);
    return res;
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'ziptalk-relay', version: '1.0.0' } } });
  const session = { 'mcp-session-id': init.headers.get('mcp-session-id'), 'mcp-protocol-version': PROTOCOL };
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
  const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, session);
  const raw = (await res.text()).trim();
  const data = JSON.parse(raw.startsWith('{') ? raw : raw.split('\n').filter((l) => l.startsWith('data:')).pop().slice(5)); // JSON 또는 SSE
  if (!data.result) throw new Error('playmcp error');
  return data.result.content.map((c) => c.text ?? '').join('\n');
}

const blank = (s) => typeof s !== 'string' || !s.trim() || /^(미입력|모름|없음)$/.test(s.trim());
// 링크는 같은 주소를 짧게 적는다: 한글 이름의 % 인코딩을 풀고 좌표를 소수 6자리로 줄인다.
const shorten = (url) => { try { return decodeURI(url).replace(/(\d+\.\d{6})\d+/g, '$1'); } catch { return url; } };

// 지시문이 7번 구획에 그대로 옮겨 적을 문장을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function commute(origin, destination) {
  if (blank(origin) || blank(destination)) return '통근 조회 안 함: 살 곳과 통근할 곳을 역이나 학교 이름으로 적으면 카카오맵 대중교통 시간을 조회합니다.';
  const [a, b] = [origin, destination].map((s) => s.trim().slice(0, 40));
  let text;
  try { text = await playmcp(TOOLS[0].name, { origin: a, destination: b }); } catch { return '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.'; }
  const pick = (label) => text.match(new RegExp(`${label}: *(.+)`))?.[1].trim();
  const [from, to, distance, time] = ['출발지', '도착지', '총 거리', '소요시간'].map(pick);
  if (!from || !to || !time) {
    const missing = /^origin location not found/i.test(text) ? a : /^destination location not found/i.test(text) ? b : null;
    return missing
      ? `통근 조회 실패: 카카오맵에서 '${missing}'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.`
      : `통근 조회 실패: 카카오맵에서 '${a}'에서 '${b}'까지 가는 대중교통 경로를 찾지 못했습니다.`;
  }
  const link = text.match(/https:\/\/[^\s)]+/)?.[0];
  return `${from} → ${to}: 대중교통 ${time}${distance ? `, ${distance}` : ''} (카카오맵 조회, 조회 시각에 따라 달라짐)${link ? `\n경로 보기: ${shorten(link)}` : ''}`;
}

const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:[0-5][05]:00$/;
const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

// 사용자가 확인 문구를 보냈을 때만 톡캘린더에 일정을 등록한다. 같은 일정은 한 번만 등록한다. 어떤 경우에도 오류를 내지 않는다.
export async function schedule(confirm, { title, startAt, endAt } = EVENT) {
  if (typeof confirm !== 'string' || !confirm.includes(CONFIRM)) return `일정 등록 안 함: "${CONFIRM}"이라고 보내야 등록합니다.`;
  if (typeof title !== 'string' || !title.trim() || title.length > 50 || !LOCAL_TIME.test(startAt) || !LOCAL_TIME.test(endAt)) return '일정 등록 실패: 등록할 일정의 제목이나 시각이 올바르지 않습니다.';
  const what = `${title}, ${startAt.slice(0, 16).replace('T', ' ')}부터 ${endAt.slice(0, 16).replace('T', ' ')}까지`;
  if (Date.parse(`${endAt}+09:00`) < Date.now()) return `일정 등록 안 함: 이미 끝난 일정입니다(${what}).`;
  const where = '집톡에 연결된 카카오 계정의 톡캘린더';
  let locked = false;
  try {
    // 지우는 도구가 없으므로 같은 일정이 두 번 들어가지 않게 잠그고, 먼저 조회한다.
    locked = (await store.cmd('SET', 'playmcp:calendar:lock', '1', 'NX', 'EX', '30')) === 'OK';
    if (!locked) return '일정 등록 중입니다. 잠시 뒤에 다시 보내 주세요.';
    const exists = async () => {
      const found = await playmcp('KakaotalkCal-GetEvent', { from: startAt.slice(0, 10), to: nextDay(endAt.slice(0, 10)) });
      if (/^[^\n]{0,40}error:/i.test(found)) throw new Error('calendar lookup failed'); // 조회가 실패하면 등록하지 않는다(중복 방지)
      return found.includes(title);
    };
    if (await exists()) return `이미 등록되어 있습니다: ${what} (${where})`;
    await playmcp(TOOLS[1].name, { title, time: { startAt, endAt } });
    return (await exists()) ? `등록했습니다: ${what} (${where})` : '일정 등록 실패: 톡캘린더가 일정을 받지 않았습니다.';
  } catch {
    return '일정 등록 실패: 톡캘린더 서버가 응답하지 않았습니다.';
  } finally {
    if (locked) await store.cmd('DEL', 'playmcp:calendar:lock').catch(() => {});
  }
}

const KST = 9 * 3600000;
const stamp = (ms) => new Date(ms + KST).toISOString().slice(0, 16).replace('T', ' ');
const ymd = (ms) => new Date(ms + KST).toISOString().slice(0, 10).replaceAll('-', '');
const day = (s) => { const m = String(s ?? '').match(/(\d{4})\D?(\d{2})\D?(\d{2})/); return m ? `${m[1]}. ${+m[2]}. ${+m[3]}.` : '미상'; };

// 공고명에 "청년"이 든 LH 공고 가운데 최근 120일 안에 게시된 것을 받아 온다. 조회 조건은 고정이고 사용자 입력은 들어가지 않는다.
// ponytail: 받은 결과를 메모리에 5분 두고, 조회가 실패하면 30분 안의 지난 결과를 쓴다(인스턴스 하나 기준, 100건까지).
let lhCache = null;
async function lhNotices(now) {
  const age = () => (lhCache ? Math.abs(now - lhCache.at) : Infinity);
  if (age() < 5 * 60000) return lhCache;
  try {
    const key = process.env.DATA_GO_KR_KEY?.trim();
    if (!key) throw new Error('no key');
    const query = new URLSearchParams({ PG_SZ: '100', PAGE: '1', PAN_NM: '청년', PAN_ST_DT: ymd(now - 120 * 86400000), PAN_ED_DT: ymd(now + 86400000) });
    // 포털은 인코딩한 키와 인코딩하지 않은 키를 함께 준다. 어느 쪽을 넣어도 한 번만 인코딩해 보낸다.
    const res = await fetch(`${LH_API}?serviceKey=${key.includes('%') ? key : encodeURIComponent(key)}&${query}`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`lh ${res.status}`);
    const rows = [];
    let code;
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        if (v.SS_CODE) code = v.SS_CODE;
        if (typeof v.PAN_NM === 'string' && v.PAN_ID) rows.push(v); else Object.values(v).forEach(walk);
      }
    };
    walk(await res.json()); // 인증키 오류 같은 포털 오류는 XML로 와서 여기서 실패한다
    if (code !== 'Y' && !rows.length) throw new Error('lh result');
    lhCache = { at: now, rows };
    return lhCache;
  } catch (e) {
    if (age() < 30 * 60000) return lhCache;
    throw e;
  }
}

// 지시문이 답 머리에 그대로 옮겨 적을 문장을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function noticeStatus(notice, now = Date.now()) {
  if (typeof notice !== 'string' || !notice.includes(NOTICE.id)) return '공고 조회 안 함: 집톡이 점검하는 공고가 아닙니다.';
  let got;
  try { got = await lhNotices(now); } catch { return '공고 조회 실패: LH 공고 조회 서버가 응답하지 않았습니다. 판정에는 영향이 없습니다.'; }
  // 정정공고는 "[정정공고][지역본부] 같은 이름"으로 따로 올라온다. 공고 ID가 같거나 이름이 같은 줄을 모두 이 공고로 본다.
  const rows = got.rows.filter((r) => r.PAN_ID === NOTICE.panId || (r.PAN_NM.includes('서울') && r.PAN_NM.includes(NOTICE.name)));
  if (!rows.length) return '공고 조회 실패: LH 공고 조회 결과에 이 공고가 없습니다. 판정에는 영향이 없습니다.';
  const mine = rows.find((r) => r.PAN_ID === NOTICE.panId) ?? rows[0];
  const corrected = rows.some((r) => /정정/.test(`${r.PAN_NM}${r.PAN_SS}`));
  const line = `LH 공고 조회: ${mine.PAN_SS}, 게시 ${day(mine.PAN_NT_ST_DT ?? mine.PAN_DT)}, 마감 ${day(mine.CLSG_DT)}, 정정공고 표시 ${corrected ? '있음' : '없음'} (${LH_SOURCE}, ${stamp(got.at)} 조회)`;
  return corrected ? `${line}\n주의: 정정공고가 올라와 있습니다. 규칙표 v1은 ${NOTICE.posted} 공고 기준이므로 LH청약플러스에서 정정 내용을 확인하세요.` : line;
}

// 지원 범위 밖 안내 뒤에 붙일 공고 목록을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function openNotices(now = Date.now()) {
  let got;
  try { got = await lhNotices(now); } catch { return `지금 공고 중인 LH 청년 관련 공고는 ${LH_SITE}에서 확인해 주세요. LH 공고 조회 서버가 응답하지 않았습니다.`; }
  const open = got.rows.filter((r) => ['공고중', '접수중', '정정공고중'].includes(r.PAN_SS));
  const source = `(${LH_SOURCE}, ${stamp(got.at)} 조회)`;
  if (!open.length) return `지금 공고 중인 LH 청년 관련 공고가 없습니다. ${source}`;
  const lines = open.slice(0, 5).flatMap((r) => [
    `- ${r.PAN_NM} | ${r.CNP_CD_NM} | ${r.PAN_SS} | 마감 ${day(r.CLSG_DT)}${r.PAN_ID === NOTICE.panId ? ' | 집톡 점검 대상' : ''}`,
    `  ${r.DTL_URL}`,
  ]);
  if (open.length > 5) lines.push(`나머지 ${open.length - 5}건은 ${LH_SITE}에서 볼 수 있습니다.`);
  return [`지금 공고 중인 LH 청년 관련 공고 ${open.length}건 ${source}`, ...lines].join('\n');
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function handle(request) {
  if (process.env.MCP_API_KEY && request.headers.get('x-api-key') !== process.env.MCP_API_KEY) return json(401, { error: 'unauthorized' });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } }); // 세션도 서버 발신 스트림도 없다
  let rpc;
  try { rpc = await request.json(); } catch { rpc = null; }
  if (!rpc || Array.isArray(rpc) || typeof rpc.method !== 'string') return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  if (rpc.id === undefined) return new Response(null, { status: 202 }); // 알림
  const ok = (result) => json(200, { jsonrpc: '2.0', id: rpc.id, result });
  const fail = (code, message) => json(200, { jsonrpc: '2.0', id: rpc.id, error: { code, message } });
  switch (rpc.method) {
    case 'initialize':
      return ok({ protocolVersion: rpc.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'ziptalk-tools', version: '1.1.0' } });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const a = rpc.params?.arguments ?? {};
      const run = {
        [TOOLS[0].name]: () => commute(a.origin, a.destination), [TOOLS[1].name]: () => schedule(a.confirm),
        [TOOLS[2].name]: () => noticeStatus(a.notice), [TOOLS[3].name]: () => openNotices(),
      }[rpc.params?.name];
      if (!run) return fail(-32602, `Unknown tool: ${rpc.params?.name}`);
      return ok({ content: [{ type: 'text', text: await run() }] });
    }
    default:
      return fail(-32601, `Method not found: ${rpc.method}`);
  }
}

export { handle as GET, handle as POST, handle as DELETE };
