// 집톡 MCP 서버 (MCP Streamable HTTP, 상태 없음). 도구 다섯 개를 낸다: 카카오맵 길찾기, 톡캘린더 일정 등록, 공고 상태 조회,
// 공고 목록 조회, 통근 기준 주택군 추천(도전숙은 통근 시간).
// 길찾기와 주택군 추천은 카카오 PlayMCP 게이트웨이(playmcp.kakao.com)의 도구를 대신 부른다. PlayMCP 액세스 토큰이 12시간마다
// 만료되므로 이 서버가 토큰을 갱신해 가며 부른다. 공고 상태와 목록은 공공데이터포털의 LH 분양임대공고문 조회 API(apis.data.go.kr),
// SH 청년안심주택 공급계획(api.odcloud.kr), SH 인터넷청약 공고 게시판(www.i-sh.co.kr)을 고정된 조건으로 부른다.
// 사용자가 적은 값 가운데 밖으로 나가는 것은 장소 이름 두 개뿐이고 PlayMCP로만 간다.
// 일정 등록은 사용자가 확인 문구를 보냈을 때만 PlayMCP 톡캘린더 도구로 팀 카카오 계정의 톡캘린더에 하고, 사용자 본인 캘린더에는
// 로그인 없이 누르는 구글 캘린더 링크와 .ics 링크(ziptalk-cal.vercel.app)를 준다. 일정은 코드에 고정되어 있다.
// 토큰 저장소(Upstash Redis)에는 토큰과 잠금만 둔다. 사용자 입력을 저장소나 로그에 남기지 않는다.
// 길찾기 결과만 같은 장소 쌍에 한해 인스턴스 메모리에 10분(최대 200건) 둔다.
// 밖의 서버가 실패해도 오류 대신 "조회 실패" 같은 문장을 돌려주어 Builder 흐름이 멈추지 않게 한다.
// 환경 변수: KV_REST_API_URL, KV_REST_API_TOKEN (Upstash Redis REST), DATA_GO_KR_KEY (공공데이터포털 인증키).
// MCP_API_KEY를 두면 x-api-key 헤더를 검사한다.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { HOUSING, DORM_HOUSING, SH_SITES } from './housing.js';

const UPSTREAM = 'https://playmcp.kakao.com/mcp';
const TOKEN_URL = 'https://playauth.kakao.com/playmcp/oauth2/token';
const CLIENT_ID = 'HElMUWdVoroTsrXxezeTSemg8gXzzCKWARb5MJux8gY'; // PlayMCP 연결 가이드에 공개된 값
const PROTOCOL = '2025-06-18';
const KEY = 'playmcp:token';
const CONFIRM = '일정 등록 확인';
// 일정은 공고마다 하나로 고정되어 있고 .ics 주소의 n 값으로 고르기만 한다.
const ICS_PAGE = 'https://ziptalk-cal.vercel.app/ics'; // 로그인 없이 휴대폰이나 PC 캘린더에 넣는 .ics 파일
const EVENTS = [
  { id: 'LH-SEOUL-2026-4', title: '[집톡] LH 서울 26년 4차 청년 매입임대 청약 신청', startAt: '2026-12-14T10:00:00', endAt: '2026-12-16T16:00:00' },
  { id: 'LH-SEOUL-2026-4-DORM', title: '[집톡] LH 서울 26년 4차 기숙사형 청년주택 청약 신청', startAt: '2026-12-14T10:00:00', endAt: '2026-12-16T16:00:00' },
  // 톡캘린더는 시작이 지난 일정을 받지 않으므로("시작 시간은 현재 시간 이후여야 합니다") 도전숙은 접수 마감일 하루로 넣는다.
  { id: 'SH-MAGOK-2026-DOJEON', title: '[집톡] SH 마곡 이음스테이(도전숙) 이메일 신청 마감일', startAt: '2026-12-18T09:00:00', endAt: '2026-12-18T18:00:00' },
];
// 집톡이 점검하는 공고 두 건. panId는 LH청약플러스 공고 주소와 LH 공고 조회 API의 PAN_ID에 쓰이는 값이다.
const NOTICE = { id: 'LH-SEOUL-2026-4', panId: '2015122300021160', name: '26년 4차 청년 매입임대주택', posted: '2026. 12. 3.' };
const DORM = { id: 'LH-SEOUL-2026-4-DORM', panId: '2015122300021163', name: '26년 4차 기숙사형 청년주택', posted: '2026. 12. 3.' };
// SH가 건설하고 강서구가 모집하는 일자리연계형 지원주택. 공고문(2026. 12. 7.)의 접수 기간과 건물 위치를 고정해 쓴다.
// seq는 SH 인터넷청약 공고 게시판의 글 번호다. 살 곳이 한 건물이므로 주택군 추천 대신 이 건물에서 통근할 곳까지의 시간을 낸다.
const DOJEON = {
  id: 'SH-MAGOK-2026-DOJEON', seq: '314237', name: '마곡 이음스테이(도전숙)', posted: '2026. 12. 7.',
  open: '2026-12-07T00:00:00', close: '2026-12-18T18:00:00', closeText: '2026. 12. 18. 18:00',
  origin: '마곡 이음스테이', lat: 37.5672, lng: 126.8388, addr: '서울특별시 강서구 마곡동로8길 33(9호선 양천향교역 8번 출구 도보 5분)',
};
// 기숙사형 식별자가 청년 매입임대 식별자를 품고 있으므로 기숙사형부터 본다.
const pickNotice = (s) => (typeof s !== 'string' ? null : s.includes(DOJEON.id) ? DOJEON : s.includes(DORM.id) ? DORM : s.includes(NOTICE.id) ? NOTICE : null);
const LH_API = 'https://apis.data.go.kr/B552555/lhLeaseNoticeInfo1/lhLeaseNoticeInfo1';
const LH_SITE = 'LH청약플러스(https://apply.lh.or.kr)';
const LH_SOURCE = 'LH 분양임대공고문 조회 API';
// SH 청년안심주택 공급계획은 한 해에 한 번 올라오는 파일이다. 2026. 9. 1. 기준 파일의 주소를 고정해 쓴다.
// ponytail: 다음 해 파일이 올라오면 SH_API의 uddi와 SH_YEAR를 바꾼다.
const SH_API = 'https://api.odcloud.kr/api/15120390/v1/uddi:1149e344-5ffe-4da8-ba23-8556bab0d652';
const SH_YEAR = 2026;
const SH_SOURCE = '서울주택도시개발공사 공급계획 2026. 9. 1. 기준, 공공데이터포털';
const SH_SITE = '청년안심주택 누리집(https://soco.seoul.go.kr/youth/main/main.do)';
// SH 인터넷청약의 주택임대 공고 게시판. 첫 쪽(최근 글 10건)만 읽는다.
const SH_BOARD = 'https://www.i-sh.co.kr/app/lay2/program/S48T1581C563/www/brd/m_247';
const SH_BOARD_SOURCE = 'SH 인터넷청약 공고 게시판';
const LIST_SOURCE = '공급주택목록(2026. 12. 3. 공고 첨부)';
const DORM_LIST_SOURCE = '기숙사형 청년주택 공급주택목록(2026. 12. 3. 공고 첨부)';
const text = (description) => ({ type: 'string', description });
const TOOLS = [
  {
    name: 'KakaoMap-GetPublicTransitDirections',
    description: 'PlayMCP 카카오맵의 대중교통 길찾기 도구를 불러, 출발지에서 도착지까지 걸리는 시간과 거리, 카카오맵 링크를 한두 줄로 돌려준다.',
    inputSchema: { type: 'object', properties: { origin: text('출발지 장소 이름'), destination: text('도착지 장소 이름') }, required: ['origin', 'destination'] },
  },
  {
    name: 'KakaotalkCal-CreateEvent',
    description: `집톡이 점검하는 공고 세 건 가운데 접수가 끝나지 않은 공고의 접수 일정을 PlayMCP 톡캘린더 도구로 집톡 팀 카카오 계정의 톡캘린더에 등록하고(같은 일정이 있으면 다시 등록하지 않음), 사용자가 로그인 없이 본인 캘린더에 넣는 구글 캘린더 링크와 .ics 링크를 공고마다 돌려준다. confirm에 확인 문구 "${CONFIRM}"이 들어 있고 "안 해", "취소", "말고" 같은 거절하는 말이 없을 때만 등록한다.`,
    inputSchema: { type: 'object', properties: { confirm: text(`사용자가 보낸 글. "${CONFIRM}"이 들어 있고 거절하는 말이 없어야 등록한다`) }, required: ['confirm'] },
  },
  {
    name: 'LH-GetNoticeStatus',
    description: `LH 서울 26년 4차 청년 매입임대 공고나 기숙사형 청년주택 공고면 공공데이터포털의 ${LH_SOURCE}를 불러 지금 상태(공고중, 접수중, 접수마감), 게시일, 마감일, 정정공고 표시 여부를 한두 줄로 돌려준다. SH 마곡 이음스테이(도전숙) 공고면 공고문의 접수 기간과 지금 시각으로 상태를 정하고, ${SH_BOARD_SOURCE}에 정정 공고가 올라왔는지 본다. notice에 "${NOTICE.id}", "${DORM.id}", "${DOJEON.id}" 가운데 하나가 들어 있을 때만 조회한다.`,
    inputSchema: { type: 'object', properties: { notice: text(`공고 식별자. "${NOTICE.id}", "${DORM.id}", "${DOJEON.id}" 가운데 하나가 들어 있어야 조회한다`) }, required: ['notice'] },
  },
  {
    name: 'LH-ListOpenNotices',
    description: `공공데이터포털의 ${LH_SOURCE}를 불러 지금 공고 중이거나 접수 중인 LH 청년 관련 공고를 다섯 건까지 공고명, 지역, 상태, 마감일, 링크로 돌려주고, ${SH_BOARD_SOURCE}의 최근 청년 관련 모집 공고와 SH 청년안심주택 공급계획에서 올해 남은 공급 예정 단지를 덧붙인다. 조회 조건은 고정이다.`,
    inputSchema: { type: 'object', properties: { request: text('이 도구를 부르는 흐름의 글. 조회 조건으로 쓰지 않고 밖으로 보내지 않는다') }, required: ['request'] },
  },
  {
    name: 'LH-RecommendHousingByCommute',
    description: `LH 서울 26년 4차 청년 매입임대 ${LIST_SOURCE}의 주택군 ${HOUSING.length}곳 가운데 도착지와 가까운 곳의 대중교통 시간을 PlayMCP 카카오맵으로 조회해, 빠른 순으로 세 곳을 공급 호수, 전용면적, 월임대료, 경로 링크와 함께 돌려준다. destination의 첫 줄에 "${DORM.id}"를 적고 다음 줄에 장소를 적으면 ${DORM_LIST_SOURCE}의 주택군 ${DORM_HOUSING.length}곳에서 고른다. gender(또는 셋째 줄)에 "남성"이나 "여성"을 적으면 본인 성별에 맞는 주택군만 고른다. SH 청년안심주택 공급 예정 단지 가운데 가장 가까운 곳의 시간도 덧붙인다. 첫 줄이 "${DOJEON.id}"이면 주택군 추천 대신 ${DOJEON.name}에서 도착지까지의 대중교통 시간을 돌려준다.`,
    inputSchema: {
      type: 'object',
      properties: {
        destination: text('통근하거나 통학할 곳의 장소 이름. 첫 줄에 공고 식별자, 마지막 줄에 성별(남성/여성)을 적을 수 있다'),
        gender: text('신청자 성별(선택). "남성" 또는 "여성"을 적으면 신청 불가능한 성별 전용 주택군을 제외한다'),
      },
      required: ['destination'],
    },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logError = (context, err) => {
  const code = err?.status ?? err?.code ?? err?.name ?? 'error';
  console.error(`ziptalk: ${context} failed (${String(code).slice(0, 40)})`);
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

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

async function releaseLock(lockKey, lockToken) {
  try {
    const current = await store.cmd('GET', lockKey);
    if (current === lockToken) await store.cmd('DEL', lockKey);
  } catch (e) {
    logError('lock.release', e);
  }
}

async function refresh(token) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh, client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`refresh ${res.status}`);
  const r = await res.json();
  return { access: r.access_token, refresh: r.refresh_token ?? token.refresh, expiresAt: Date.now() + r.expires_in * 1000, refreshedAt: Date.now() };
}

// 만료 30분 전부터 갱신한다. 두 요청이 같은 갱신 토큰을 동시에 쓰면 하나가 무효가 되므로 잠금을 건다.
// 게이트웨이가 지금 토큰을 거절했으면(failedAccess) 만료 전이라도 갱신하되, 갱신 토큰을 돌릴 때마다 잃을 위험이 있으므로
// 마지막 갱신에서 10분이 지났을 때만 한다.
const FORCE_COOLDOWN = 10 * 60000;
export async function accessToken(failedAccess = null) {
  const mustRefresh = (t) => Boolean(failedAccess && t.access === failedAccess && Date.now() - (t.refreshedAt ?? 0) > FORCE_COOLDOWN);
  for (let attempt = 0; attempt < 10; attempt++) {
    const raw = await store.cmd('GET', KEY);
    if (!raw) throw new Error('token unavailable');
    const token = JSON.parse(raw);
    if (!mustRefresh(token) && token.expiresAt - Date.now() > 30 * 60 * 1000) return token.access;
    const lockToken = randomUUID();
    if ((await store.cmd('SET', `${KEY}:lock`, lockToken, 'NX', 'EX', '60')) === 'OK') {
      try {
        const latestRaw = await store.cmd('GET', KEY);
        if (!latestRaw) throw new Error('token unavailable');
        const latest = JSON.parse(latestRaw);
        if (!mustRefresh(latest) && latest.expiresAt - Date.now() > 30 * 60 * 1000) return latest.access;
        const next = await refresh(latest);
        // 새 갱신 토큰을 저장하지 못하면 다시는 갱신할 수 없으므로 저장은 몇 번 더 시도한다.
        for (let i = 0; ; i++) {
          try {
            await store.cmd('SET', KEY, JSON.stringify(next));
            break;
          } catch (e) {
            if (i === 3) throw e;
            await sleep(150 * (i + 1));
          }
        }
        return next.access;
      } finally {
        await releaseLock(`${KEY}:lock`, lockToken);
      }
    }
    if (attempt < 9) await sleep(1500); // 다른 요청이 갱신하는 중이면 기다렸다가 다시 읽는다(느린 갱신도 기다리도록 13.5초까지)
  }
  throw new Error('token unavailable');
}

// 인스턴스 하나가 PlayMCP에 동시에 보내는 요청 수 상한과 429 재시도 대기 시간. 게이트웨이 한도(한꺼번에 15번, 1초에 3번)는 429 재시도로 견딘다.
const MAX_CONCURRENT = 7; // 추천 한 번의 길찾기(주택군 6건과 SH 단지 1건)가 한 번에 나가도록
let activePlaymcp = 0;
const playmcpQueue = [];
async function withPlaymcpLimit(fn) {
  if (activePlaymcp >= MAX_CONCURRENT) await new Promise((resolve) => playmcpQueue.push(resolve)); // 자리를 넘겨받음
  else activePlaymcp++;
  try {
    return await fn();
  } finally {
    const next = playmcpQueue.shift();
    if (next) next();
    else activePlaymcp--;
  }
}

function retryAfterMs(res, attempt) {
  const ra = res.headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 3000);
    const dateMs = Date.parse(ra);
    if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), 3000);
  }
  return 400 * (attempt + 1) + Math.floor(Math.random() * 200);
}

function parseMcpPayload(raw) {
  if (!raw) throw new Error('playmcp empty response');
  if (raw.startsWith('{')) return JSON.parse(raw);
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 앞쪽 data: 줄을 계속 확인한다
    }
  }
  throw new Error('playmcp invalid sse');
}

async function postUpstream(token, body, extra) {
  for (let i = 0; ; i++) {
    const res = await withPlaymcpLimit(() => fetch(UPSTREAM, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    }));
    if (res.status === 429 && i < 4) {
      await sleep(retryAfterMs(res, i));
      continue;
    }
    if (!res.ok) throw Object.assign(new Error(`playmcp ${res.status}`), { status: res.status });
    return res;
  }
}

// PlayMCP 게이트웨이에 세션을 열고, 그 세션으로 도구를 부르는 함수를 돌려준다. 그 함수는 결과 글을 돌려준다.
// 게이트웨이는 요청을 한꺼번에 15번, 그 뒤로는 1초에 3번까지만 받는다(응답의 x-ratelimit 헤더). 그래서 연 세션을 5분 동안
// 다시 쓰고, 429가 오면 잠깐 기다렸다가 다시 보낸다.
// ponytail: 세션은 인스턴스 메모리에만 둔다. 인스턴스가 여럿이면 저마다 세션을 연다.
let live = null;
let opening = null;

async function openSession() {
  if (opening) {
    try {
      return await opening;
    } catch {
      // 함께 기다린 열기가 실패했으면 한 번은 직접 연다
    }
    if (opening) return opening;
  }
  const p = (async () => {
    let token = await accessToken();
    const initBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'ziptalk-relay', version: '1.0.0' } },
    };
    let init;
    try {
      init = await postUpstream(token, initBody);
    } catch (e) {
      // 세션 열기에서 토큰을 거절당했을 때만 갱신한다(10분에 한 번까지). 같은 토큰이면 다시 보내도 소용없다.
      if (e.status !== 401) throw e;
      const next = await accessToken(token);
      if (next === token) throw e;
      token = next;
      init = await postUpstream(token, initBody);
    }
    const sid = init.headers.get('mcp-session-id');
    const headers = { 'mcp-protocol-version': PROTOCOL };
    if (sid) headers['mcp-session-id'] = sid;
    await postUpstream(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
    live = { token, headers, at: Date.now() };
    return live;
  })();
  opening = p;
  try {
    return await p;
  } finally {
    if (opening === p) opening = null;
  }
}

async function session() {
  const token = await accessToken();
  const now = Date.now();
  if (!live || live.token !== token || now < live.at || now - live.at > 5 * 60000) {
    await openSession();
  }
  return async (name, args) => {
    const send = (cur) => postUpstream(cur.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, cur.headers);
    let cur = live;
    const t = Date.now();
    if (!cur || t < cur.at || t - cur.at > 5 * 60000) cur = await openSession();
    let res;
    // 게이트웨이가 세션을 잊었거나(4xx, 401 포함) 하면 같은 토큰으로 세션을 한 번 다시 연다. 토큰 갱신은 세션 열기가 거절될 때만 한다.
    try {
      res = await send(cur);
    } catch (e) {
      if (!(e.status >= 400 && e.status < 500) || e.status === 429) throw e;
      if (live === cur) live = null;
      cur = await openSession();
      res = await send(cur);
    }
    const raw = (await res.text()).trim();
    const data = parseMcpPayload(raw);
    if (!data?.result || data.result.isError || !Array.isArray(data.result.content)) throw new Error('playmcp error');
    return data.result.content.map((c) => c.text ?? '').join('\n');
  };
}
const playmcp = async (name, args) => (await session())(name, args);

// 길찾기 응답 메모리 캐시 (10분 TTL, 최대 200건 LRU).
const ROUTE_TTL = 10 * 60000;
const ROUTE_MAX = 200;
const routeCache = new Map();
const fresh = (cache, now, ttl) => Boolean(cache && now >= cache.at && now - cache.at < ttl);

function getCachedRoute(origin, destination, now) {
  const k = `${origin}\0${destination}`;
  const hit = routeCache.get(k);
  if (!hit) return null;
  if (fresh(hit, now, ROUTE_TTL)) {
    routeCache.delete(k);
    routeCache.set(k, hit);
    return hit.text;
  }
  routeCache.delete(k);
  return null;
}

function setCachedRoute(origin, destination, value, now) {
  const k = `${origin}\0${destination}`;
  routeCache.delete(k);
  routeCache.set(k, { at: now, text: value });
  while (routeCache.size > ROUTE_MAX) {
    const oldest = routeCache.keys().next().value;
    routeCache.delete(oldest);
  }
}

const cleanText = (s) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
const cleanPlace = (s) => cleanText(s).slice(0, 40);
const BLANK_RE = /^(미입력|모름|없음|미정|해당\s*없음|알\s*수\s*없음|null|none|n\/a|-)$/i;
const blank = (s) => {
  if (typeof s !== 'string') return true;
  const t = cleanText(s);
  return !t || BLANK_RE.test(t);
};

// 링크는 같은 주소를 짧게 적는다: 한글 이름의 % 인코딩을 풀고 좌표를 소수 6자리로 줄이되 마크다운/자동링크를 깨는 문자는 인코딩을 유지한다.
const UNSAFE_URL_CHARS = { ' ': '%20', '(': '%28', ')': '%29', '[': '%5B', ']': '%5D' };
const shorten = (url) => {
  try {
    return decodeURI(url)
      .replace(/(\d+\.\d{6})\d+/g, '$1')
      .replace(/[ ()[\]]/g, (c) => UNSAFE_URL_CHARS[c]);
  } catch {
    return typeof url === 'string' ? url.replace(/[ ()[\]]/g, (c) => UNSAFE_URL_CHARS[c]) : url;
  }
};

// 길찾기 결과 글에서 장소 이름, 거리, 시간, 링크, 출발·도착 좌표를 읽는다.
function parseRoute(raw) {
  if (typeof raw !== 'string') return { from: undefined, to: undefined, distance: undefined, time: undefined, link: undefined, sp: null, ep: null };
  const pick = (label) => {
    const m = raw.match(new RegExp(`(?:\\*{1,2}|_{1,2})?${label}\\s*(?:\\*{1,2}|_{1,2})?\\s*[:：]\\s*(?:\\*{1,2}|_{1,2})?\\s*([^\\r\\n]+)`));
    return m?.[1].replace(/(?:\*{1,2}|_{1,2})\s*$/, '').trim();
  };
  const point = (k) => { const m = raw.match(new RegExp(`[?&]${k}=([\\d.]+),([\\d.]+)`)); return m ? { lat: +m[1], lng: +m[2] } : null; };
  const [from, to, distance, time] = ['출발지', '도착지', '총 거리', '소요시간'].map(pick);
  return { from, to, distance, time, link: raw.match(/https:\/\/[^\s)]+/)?.[0], sp: point('sp'), ep: point('ep') };
}

async function fetchTransit(origin, destination, now = Date.now(), caller = null) {
  const cached = getCachedRoute(origin, destination, now);
  if (cached !== null) return cached;
  const call = caller ? await caller() : await session();
  const raw = await call(TOOLS[0].name, { origin, destination });
  if (parseRoute(raw).time) setCachedRoute(origin, destination, raw, now);
  return raw;
}

// 지시문이 7번 구획에 그대로 옮겨 적을 문장을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function commute(origin, destination, now = Date.now()) {
  if (blank(origin) || blank(destination)) return '통근 조회 안 함: 살 곳과 통근할 곳을 역이나 학교 이름으로 적으면 카카오맵 대중교통 시간을 조회합니다.';
  const [a, b] = [origin, destination].map(cleanPlace);
  let raw;
  try {
    raw = await fetchTransit(a, b, now);
  } catch (e) {
    logError('commute', e);
    return '통근 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.';
  }
  const { from, to, distance, time, link } = parseRoute(raw);
  if (!from || !to || !time) {
    const missing = /^origin location not found/i.test(raw) ? a : /^destination location not found/i.test(raw) ? b : null;
    return missing
      ? `통근 조회 실패: 카카오맵에서 '${missing}'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.`
      : `통근 조회 실패: 카카오맵에서 '${a}'에서 '${b}'까지 가는 대중교통 경로를 찾지 못했습니다.`;
  }
  return `${from} → ${to}: 대중교통 ${time}${distance ? `, ${distance}` : ''} (카카오맵 조회, 조회 시각에 따라 달라짐)${link ? `\n경로 보기: ${shorten(link)}` : ''}`;
}

const KST = 9 * 3600000;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:[0-5][05]:00$/;
// 흐름이 사용자 글을 그대로 넘기므로, 확인 문구가 들어 있고 거절하는 말('안 해', '취소', '말고', '하지 마' 등)이 없을 때만 등록한다.
// '안녕', '안에', '안내', '편안하게', '…가 아니라'는 거절로 보지 않는다.
const CONFIRM_HAS = /일정\s*등록\s*확인/;
const CONFIRM_NEG = /(?:^|[^가-힣]|확인|등록)안\s*(?:함|해|할|하|되|돼|될)|하지\s*마|취소|말고|^\s*아니|아니고/;

function parseKstLocalTime(isoLocal) {
  if (typeof isoLocal !== 'string' || !LOCAL_TIME.test(isoLocal)) return NaN;
  const ms = Date.parse(`${isoLocal}+09:00`);
  if (!Number.isFinite(ms)) return NaN;
  // 존재하지 않는 날짜(예: 2월 30일)가 다음 달로 넘어가지 않았는지 확인한다.
  if (new Date(ms + KST).toISOString().slice(0, 19) !== isoLocal) return NaN;
  return ms;
}

const CAL_ERR = /^(?:[^\n]{0,40}(?:error:|오류|에러|실패|권한이 없|인증[^\n]{0,10}실패|조회할 수 없|호출[^\n]{0,10}실패))/i;
const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const hm = (s) => s.slice(0, 16).replace('T', ' ');
const utc = (s) => new Date(`${s}+09:00`).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
// 괄호도 인코딩해야 마크다운 링크가 끊기지 않는다.
const gcal = (e) => `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(e.title).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}&dates=${utc(e.startAt)}/${utc(e.endAt)}`;

// 접수가 끝나지 않은 일정을 팀 카카오 계정의 톡캘린더에 넣고 줄마다 결과를 돌려준다. 지우는 도구가 없으므로 잠그고, 한 번 조회해 없는 것만 넣는다.
async function teamCalendar(open) {
  const lockToken = randomUUID();
  let locked = false;
  try {
    locked = (await store.cmd('SET', 'playmcp:calendar:lock', lockToken, 'NX', 'EX', '30')) === 'OK';
    if (!locked) return ['팀 톡캘린더 등록 중입니다. 잠시 뒤에 다시 보내 주세요.'];
    const from = open.map((e) => e.startAt.slice(0, 10)).sort()[0];
    const to = nextDay(open.map((e) => e.endAt.slice(0, 10)).sort().at(-1)); // 30일을 넘지 않음(12. 7.~12. 19.)
    const look = async () => {
      const t = await playmcp('KakaotalkCal-GetEvent', { from, to });
      if (CAL_ERR.test(t.trim())) throw new Error('calendar lookup failed'); // 조회가 실패하면 등록하지 않는다(중복 방지)
      return t;
    };
    const before = await look();
    const missing = open.filter((e) => !before.includes(e.title));
    for (const e of missing) await playmcp(TOOLS[1].name, { title: e.title, time: { startAt: e.startAt, endAt: e.endAt } });
    const after = missing.length ? await look() : before;
    return open.map((e) => {
      const what = `${e.title}, ${hm(e.startAt)}부터 ${hm(e.endAt)}까지`;
      if (!missing.includes(e)) return `- 이미 등록되어 있습니다: ${what}`;
      return after.includes(e.title) ? `- 등록했습니다: ${what}` : `- 등록 실패(톡캘린더가 일정을 받지 않음): ${what}`;
    });
  } catch (e) {
    logError('schedule', e);
    return ['팀 톡캘린더 등록 실패: 톡캘린더 서버가 응답하지 않았습니다.'];
  } finally {
    if (locked) await releaseLock('playmcp:calendar:lock', lockToken);
  }
}

// 사용자가 확인 문구를 보냈을 때만 등록한다. 엔드포인트를 부르는 사람이 누구인지 이 서버는 알 수 없으므로
// PlayMCP 톡캘린더 도구로는 팀 카카오 계정의 톡캘린더에 넣고, 사용자 본인 캘린더에는 로그인 없이 누르는 링크를 준다.
// 이미 끝난 일정은 빼고, 어떤 경우에도 오류를 내지 않는다.
export async function schedule(confirm, now = Date.now()) {
  if (typeof confirm !== 'string' || !CONFIRM_HAS.test(confirm) || CONFIRM_NEG.test(confirm)) return `일정 등록 안 함: "${CONFIRM}"이라고 보내야 등록합니다.`;
  const open = EVENTS.filter((e) => parseKstLocalTime(e.endAt) > now);
  if (!open.length) return '일정 등록 안 함: 집톡이 점검하는 공고의 접수 일정이 모두 끝났습니다.';
  return [
    '집톡 팀 카카오 계정의 톡캘린더(PlayMCP 톡캘린더 도구)',
    ...(await teamCalendar(open)),
    '',
    '내 캘린더에 넣기(로그인 없이 한 번 누르면 됩니다)',
    ...open.map((e) => `- ${e.title.replace('[집톡] ', '')}: [구글 캘린더에 넣기](${gcal(e)}) | [휴대폰이나 PC 캘린더에 넣기(.ics)](${ICS_PAGE}?n=${e.id})`),
  ].join('\n');
}

const stamp = (ms) => new Date(ms + KST).toISOString().slice(0, 16).replace('T', ' ');
const ymd = (ms) => new Date(ms + KST).toISOString().slice(0, 10).replaceAll('-', '');
const day = (s) => { const m = String(s ?? '').match(/(\d{4})\D?(\d{2})\D?(\d{2})/); return m ? `${m[1]}. ${+m[2]}. ${+m[3]}.` : '미상'; };

// 포털은 인코딩한 키와 인코딩하지 않은 키를 함께 준다. 어느 쪽을 넣어도 한 번만 인코딩해 보낸다.
const dataKey = () => {
  const key = process.env.DATA_GO_KR_KEY?.trim();
  if (!key) throw new Error('no key');
  return key.includes('%') ? key : encodeURIComponent(key);
};

// 공고명에 "청년"이 든 LH 공고 가운데 최근 120일 안에 게시된 것을 받아 온다. 조회 조건은 고정이고 사용자 입력은 들어가지 않는다.
// ponytail: 받은 결과를 메모리에 5분 두고, 조회가 실패하면 30분 안의 지난 결과를 쓴다(인스턴스 하나 기준, 100건까지).
const LH_TTL = 5 * 60000;
const LH_STALE = 30 * 60000;
let lhCache = null;
let lhInFlight = null;
async function lhNotices(now) {
  if (fresh(lhCache, now, LH_TTL)) return lhCache;
  if (lhInFlight) return lhInFlight;
  const p = (async () => {
    try {
      const query = new URLSearchParams({ PG_SZ: '100', PAGE: '1', PAN_NM: '청년', PAN_ST_DT: ymd(now - 120 * 86400000), PAN_ED_DT: ymd(now + 86400000) });
      const res = await fetch(`${LH_API}?serviceKey=${dataKey()}&${query}`, { signal: AbortSignal.timeout(6000) });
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
      logError('lhNotices', e);
      if (fresh(lhCache, now, LH_STALE)) return lhCache;
      throw e;
    }
  })();
  lhInFlight = p;
  try {
    return await p;
  } finally {
    if (lhInFlight === p) lhInFlight = null;
  }
}

const normWs = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const dateNum = (s) => +(String(s ?? '').replace(/\D/g, '').slice(0, 8) || 0);

// 지시문이 답 머리에 그대로 옮겨 적을 문장을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function noticeStatus(notice, now = Date.now()) {
  const target = pickNotice(notice);
  if (!target) return '공고 조회 안 함: 집톡이 점검하는 공고가 아닙니다.';
  if (target === DOJEON) return dojeonStatus(now);
  let got;
  try { got = await lhNotices(now); } catch { return '공고 조회 실패: LH 공고 조회 서버가 응답하지 않았습니다. 판정에는 영향이 없습니다.'; }
  // 정정공고는 "[정정공고][지역본부] 같은 이름"으로 따로 올라온다. 공고 ID가 같거나 공백 정규화 이름이 같은 줄을 모두 이 공고로 본다.
  const targetName = normWs(target.name);
  const targetCompact = targetName.replace(/\s+/g, '');
  const rows = got.rows.filter((r) => {
    if (r.PAN_ID === target.panId) return true;
    const nm = normWs(r.PAN_NM);
    return nm.includes('서울') && (nm.includes(targetName) || nm.replace(/\s+/g, '').includes(targetCompact));
  });
  if (!rows.length) return '공고 조회 실패: LH 공고 조회 결과에 이 공고가 없습니다. 판정에는 영향이 없습니다.';
  const baseRow = rows.find((r) => r.PAN_ID === target.panId) ?? rows[0];
  const correctionRows = rows
    .filter((r) => /정정/.test(`${r.PAN_NM ?? ''}${r.PAN_SS ?? ''}`))
    .sort((a, b) => dateNum(b.PAN_NT_ST_DT ?? b.PAN_DT) - dateNum(a.PAN_NT_ST_DT ?? a.PAN_DT));
  const corrected = correctionRows.length > 0;
  const active = correctionRows[0] ?? baseRow;
  const status = active.PAN_SS ?? baseRow.PAN_SS;
  const posted = day(active.PAN_NT_ST_DT ?? active.PAN_DT ?? baseRow.PAN_NT_ST_DT ?? baseRow.PAN_DT);
  const close = day(active.CLSG_DT ?? baseRow.CLSG_DT);
  const line = `LH 공고 조회: ${status}, 게시 ${posted}, 마감 ${close}, 정정공고 표시 ${corrected ? '있음' : '없음'} (${LH_SOURCE}, ${stamp(got.at)} 조회)`;
  return corrected ? `${line}\n주의: 정정공고가 올라와 있습니다. 규칙표 ${target === DORM ? '기숙사형 v2' : 'v2'}는 ${target.posted} 공고 기준이므로 LH청약플러스에서 정정 내용을 확인하세요.` : line;
}

// 지원 범위 밖 안내 뒤에 붙일 공고 목록을 만든다. 어떤 경우에도 오류를 내지 않는다.
export async function openNotices(now = Date.now()) {
  let got;
  try { got = await lhNotices(now); } catch { return `지금 공고 중인 LH 청년 관련 공고는 ${LH_SITE}에서 확인해 주세요. LH 공고 조회 서버가 응답하지 않았습니다.`; }
  const priority = (r) => {
    if ([NOTICE.panId, DORM.panId].includes(r.PAN_ID)) return 0;
    if (/서울/.test(`${r.CNP_CD_NM ?? ''} ${r.PAN_NM ?? ''}`)) return 1;
    return 2;
  };
  const open = got.rows
    .filter((r) => ['공고중', '접수중', '정정공고중'].includes(r.PAN_SS))
    .sort((a, b) => priority(a) - priority(b));
  const source = `(${LH_SOURCE}, ${stamp(got.at)} 조회)`;
  if (!open.length) return `지금 공고 중인 LH 청년 관련 공고가 없습니다. ${source}`;
  const lines = open.slice(0, 5).flatMap((r) => [
    `- ${r.PAN_NM} | ${r.CNP_CD_NM} | ${r.PAN_SS} | 마감 ${day(r.CLSG_DT)}${[NOTICE.panId, DORM.panId].includes(r.PAN_ID) ? ' | 집톡 점검 대상' : ''}`,
    `  ${r.DTL_URL}`,
  ]);
  if (open.length > 5) lines.push('', `나머지 ${open.length - 5}건은 ${LH_SITE}에서 볼 수 있습니다.`);
  return [`지금 공고 중인 LH 청년 관련 공고 ${open.length}건 ${source}`, ...lines].join('\n');
}

// SH 청년안심주택 공급계획(단지명, 소재지, 공급 호수, 공급 예정 월)을 받아 온다. 조회 조건은 고정이다.
// ponytail: 한 해 계획이라 메모리에 한 시간 두고, 조회가 실패하면 24시간 안의 지난 결과를 쓴다(인스턴스 하나 기준).
const SH_TTL = 3600000;
const SH_STALE = 24 * 3600000;
let shCache = null;
let shInFlight = null;
async function shPlan(now) {
  if (fresh(shCache, now, SH_TTL)) return shCache;
  if (shInFlight) return shInFlight;
  const p = (async () => {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(`${SH_API}?page=1&perPage=100&returnType=JSON&serviceKey=${dataKey()}`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`sh ${res.status}`);
        const rows = (await res.json()).data
          .map((r) => ({ site: r['단지명'], units: r['공급호수'], month: r['공급(예정)월'] }))
          .filter((r) => typeof r.site === 'string' && Number.isInteger(r.month));
        shCache = { at: now, rows };
        return shCache;
      } catch (e) {
        if (i === 0) continue; // 배포 직후 첫 조회가 한 번 실패한 적이 있어 한 번 더 해 본다
        logError('shPlan', e);
        if (fresh(shCache, now, SH_STALE)) return shCache;
        throw e;
      }
    }
  })();
  shInFlight = p;
  try {
    return await p;
  } finally {
    if (shInFlight === p) shInFlight = null;
  }
}
// 올해 계획에서 이번 달과 그 뒤에 공급이 잡힌 단지만 남긴다.
const shUpcoming = (got, now) => {
  const kst = new Date(now + KST);
  return kst.getUTCFullYear() === SH_YEAR ? got.rows.filter((r) => r.month >= kst.getUTCMonth() + 1).sort((a, b) => a.month - b.month) : [];
};

// SH 인터넷청약 주택임대 공고 게시판의 첫 쪽(글 번호, 제목, 등록일)을 읽는다. 조회 조건은 고정이다.
// ponytail: 메모리에 10분 두고, 조회가 실패하면 6시간 안의 지난 결과를 쓴다(인스턴스 하나 기준). 게시판 화면이 바뀌면 읽는 식을 고친다.
const BOARD_TTL = 10 * 60000;
const BOARD_STALE = 6 * 3600000;
const boardCache = new Map(); // 주소 → { at, rows }
const boardInFlight = new Map();
const stripTags = (h) => h.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
export function parseShBoard(html) {
  const rows = [];
  for (const tr of String(html).match(/<tr[\s\S]*?<\/tr>/g) ?? []) {
    const seq = tr.match(/getDetailView\('(\d+)'\)/)?.[1];
    const date = tr.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => stripTags(m[1]));
    const title = cells[1]?.replace(/^NEW\s*/, '').trim();
    if (seq && date && title) rows.push({ seq, title: title.slice(0, 120), date });
  }
  return rows;
}
// word를 주면 게시판의 제목 검색 결과 첫 쪽을 읽는다(조건은 코드에 고정된 낱말뿐이다).
async function shBoard(now, word = '') {
  const url = `${SH_BOARD}/list.do?multi_itm_seq=2${word ? `&srchTp=0&srchWord=${encodeURIComponent(word)}` : ''}`;
  const cached = boardCache.get(url);
  if (fresh(cached, now, BOARD_TTL)) return cached;
  if (boardInFlight.has(url)) return boardInFlight.get(url);
  const p = (async () => {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (ziptalk notice check)' }, signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`board ${res.status}`);
      const rows = parseShBoard(await res.text());
      if (!rows.length) throw new Error('board empty');
      const got = { at: now, rows };
      boardCache.set(url, got);
      return got;
    } catch (e) {
      logError('shBoard', e);
      if (fresh(cached, now, BOARD_STALE)) return cached;
      throw e;
    }
  })();
  boardInFlight.set(url, p);
  try {
    return await p;
  } finally {
    if (boardInFlight.get(url) === p) boardInFlight.delete(url);
  }
}
const boardLink = (seq) => `${SH_BOARD}/view.do?multi_itm_seq=2&seq=${seq}`;
const dojeonState = (now) => (now < parseKstLocalTime(DOJEON.open) ? '접수 전' : now <= parseKstLocalTime(DOJEON.close) ? '접수중' : '접수마감');
// 정정 공고: 이번 공고 뒤에 올라온 마곡 도전숙 글 가운데 정정, 변경, 연장, 취소를 말하는 것. 다른 회차(제목에 다른 공고일)는 뺀다.
const isDojeonFix = (r) => r.seq !== DOJEON.seq && r.date >= DOJEON.open.slice(0, 10) && /마곡/.test(r.title) && /도전숙|이음스테이/.test(r.title)
  && /정정|변경|연장|취소/.test(r.title) && !(/\d{4}\.\s*\d{1,2}\.\s*\d{1,2}\.?\s*\)?\s*공고/.test(r.title) && !/2026\.\s*12\.\s*7/.test(r.title));

// 도전숙 공고의 상태 줄. 상태는 공고문의 접수 기간과 지금 시각으로 정하고, 게시판에 정정 공고가 있는지만 본다. 어떤 경우에도 오류를 내지 않는다.
async function dojeonStatus(now) {
  const head = `SH 공고 조회: ${dojeonState(now)}, 게시 ${DOJEON.posted}, 마감 ${DOJEON.closeText}`;
  let got;
  try { got = await shBoard(now, '도전숙'); } catch { return `${head}, 정정공고 확인 못 함 (공고문 일정 기준, ${SH_BOARD_SOURCE} 조회 실패. 판정에는 영향이 없습니다)`; }
  const fix = got.rows.find(isDojeonFix);
  const line = `${head}, 정정공고 표시 ${fix ? '있음' : '없음'} (공고문 일정 기준, ${SH_BOARD_SOURCE} ${stamp(got.at)} 조회)`;
  return fix ? `${line}\n주의: '${fix.title}' 글이 올라와 있습니다. 규칙표 도전숙 v1은 ${DOJEON.posted} 공고 기준이므로 SH 인터넷청약에서 바뀐 내용을 확인하세요.` : line;
}

// 공고 목록 뒤에 붙일 SH 모집 공고와 공급 예정 단지를 만든다. 어떤 경우에도 오류를 내지 않는다.
const YOUTH_RE = /청년|도전숙|이음스테이/;
// ponytail: 게시판 제목에는 접수 기간이 없으므로, 공고문으로 접수가 끝난 것을 확인한 글은 번호로 뺀다(금천구 특화형 매입임대, 서류접수 2026. 12. 8. 마감).
const SH_CLOSED = new Set(['314336']);
const NOT_RECRUIT_RE = /당첨|발표|결과|계약|입주대상자|안내|서류제출/;
async function shLines(now) {
  const [board, plan] = await Promise.allSettled([shBoard(now), shPlan(now)]);
  const out = [];
  const recent = (r) => now - Date.parse(`${r.date}T00:00:00+09:00`) < 60 * 86400000;
  const others = board.status === 'fulfilled'
    ? board.value.rows.filter((r) => r.seq !== DOJEON.seq && !SH_CLOSED.has(r.seq) && YOUTH_RE.test(r.title) && /모집/.test(r.title) && !NOT_RECRUIT_RE.test(r.title) && recent(r)).slice(0, 4)
    : [];
  const dojeonOpen = dojeonState(now) !== '접수마감';
  if (dojeonOpen || others.length) {
    out.push(`SH 청년 관련 모집 공고 (${board.status === 'fulfilled' ? `${SH_BOARD_SOURCE}, ${stamp(board.value.at)} 조회` : `${SH_BOARD_SOURCE} 조회 실패, 집톡 점검 공고만 표시`})`);
    if (dojeonOpen) out.push(`- ${DOJEON.name} 입주자 모집 공고 | 게시 ${DOJEON.posted} | ${dojeonState(now)}, 마감 ${DOJEON.closeText} | 집톡 점검 대상`, `  ${boardLink(DOJEON.seq)}`);
    for (const r of others) out.push(`- ${r.title} | 게시 ${day(r.date)} | 접수 기간은 공고문에서 확인`, `  ${boardLink(r.seq)}`);
    out.push('');
  }
  if (plan.status === 'fulfilled') {
    const rows = shUpcoming(plan.value, now);
    if (rows.length) out.push(`SH 청년안심주택 공급 예정 단지 ${rows.length}곳 (${SH_SOURCE}, ${stamp(plan.value.at)} 조회)`, ...rows.map((r) => `- ${r.month}월 | ${r.site} | ${r.units}호`), '');
  } else {
    out.push('SH 청년안심주택 공급계획은 지금 조회하지 못했습니다.', '');
  }
  if (!out.length) return '';
  out.push(`SH 모집공고는 SH 인터넷청약(https://www.i-sh.co.kr)과 ${SH_SITE}에서 확인해 주세요. 집톡이 점검하는 SH 공고는 ${DOJEON.name} 한 건입니다.`);
  return out.join('\n');
}

// LH 공고 목록과 SH 공급 예정 단지를 한 글로 묶는다.
export async function notices(now = Date.now()) {
  const [lh, sh] = await Promise.all([openNotices(now), shLines(now)]);
  return sh ? `${lh}\n\n${sh}` : lh;
}

const km = (a, b) => { const r = Math.PI / 180; return 6371 * Math.hypot((b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r), (b.lat - a.lat) * r); };
const minutes = (s) => {
  if (typeof s !== 'string') return 0;
  const h = +(s.match(/(\d+)\s*시간/)?.[1] ?? 0);
  const m = +(s.match(/(\d+)\s*분/)?.[1] ?? 0);
  const total = h * 60 + m;
  if (total > 0) return total;
  if (/\d+\s*초/.test(s)) return 1;
  return 0;
};
// 물결표 두 개는 마크다운 화면에서 취소선이 되므로 범위는 붙임표로 적는다
const span = ([lo, hi], f) => (f(lo) === f(hi) ? f(lo) : `${f(lo)}-${f(hi)}`);
const man = (won) => (won / 10000).toFixed(1); // 만 원, 소수 한 자리
const NEAR = 5; // 대중교통 시간을 조회할 주택군 수
// 도착지 좌표를 얻으려고 처음 한 번 부를 때 쓰는 주택군. 가운데에 있는 곳일수록 뒤의 후보에 다시 들 가능성이 크다.
const seedsFor = (list) => {
  const c = { lat: list.reduce((t, h) => t + h.lat, 0) / list.length, lng: list.reduce((t, h) => t + h.lng, 0) / list.length };
  const s = [...list].sort((a, b) => km(a, c) - km(b, c));
  return [s[0], s.find((h) => km(h, s[0]) > 1) ?? s[1]];
};
const SEEDS = seedsFor(HOUSING);
const DORM_SEEDS = seedsFor(DORM_HOUSING);

const isWomenOnly = (h) => Boolean(h.women || h.sex === '여성전용');
const isMenOnly = (h) => Boolean(h.men || h.sex === '남성전용');
const isMixed = (h) => !isWomenOnly(h) && !isMenOnly(h);
const parseGender = (s) => {
  if (typeof s !== 'string') return null;
  const t = cleanText(s);
  if (/^(남|남성|남자|male|m)$/i.test(t)) return 'M';
  if (/^(여|여성|여자|female|f)$/i.test(t)) return 'F';
  return null;
};
const isDestNotFound = (raw) => /^destination location not found/i.test(raw);
const isNoRoute = (raw) => /경로가 없|경로를 찾|대중교통.*없|no\s+(?:public\s+transit\s+)?route|route\s+not\s+found/i.test(raw);

// 통근할 곳에서 대중교통으로 가까운 주택군 세 곳을 고른다. 판정 답 뒤에 그대로 붙는다. 어떤 경우에도 오류를 내지 않는다.
// ponytail: 60곳을 다 조회하지 않고 직선거리로 가까운 5곳만 조회한다. 더 정확히 하려면 NEAR를 늘린다(호출이 그만큼 는다).
export async function recommend(destination, now = Date.now(), gender = undefined) {
  // 흐름은 "공고 식별자 줄바꿈 장소 [줄바꿈 성별]"로 넘길 수 있다. 첫 줄이 유효한 공고 식별자일 때만 떼어 낸다.
  let pickedNotice = null;
  let lineGender = null;
  let rawDest = '';
  if (typeof destination === 'string') {
    const rawLines = destination.split(/\r?\n/);
    if (rawLines.length > 1 && rawLines[0].trim() === 'OTHER') return '통근 기준 주택군 추천 안 함: 집톡이 점검하는 공고가 아닙니다.';
    if (rawLines.length > 1) {
      const candidate = pickNotice(rawLines[0].trim());
      if (candidate) {
        pickedNotice = candidate;
        rawLines.shift();
      }
    }
    while (rawLines.length > 1 && !rawLines.at(-1).trim()) rawLines.pop();
    if (rawLines.length > 1) {
      const g = parseGender(rawLines.at(-1));
      if (g) {
        lineGender = g;
        rawLines.pop();
      }
    }
    rawDest = rawLines.join(' ');
  }
  if (pickedNotice === DOJEON) return dojeonCommute(rawDest, now);
  const dorm = pickedNotice === DORM;
  const LIST = dorm ? DORM_HOUSING : HOUSING;
  const resolvedGender = parseGender(gender) ?? lineGender;
  if (blank(rawDest)) return `통근 기준 주택군 추천 안 함: 통근하거나 통학할 곳을 학교, 직장, 역 이름으로 적으면 이 공고의 주택군 ${LIST.length}곳 가운데 대중교통으로 가까운 세 곳을 골라 드립니다.`;
  const dest = cleanPlace(rawDest);
  const down = '통근 기준 주택군 추천 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.';
  let callPromise = null;
  const getCall = () => (callPromise ??= session());
  // 출발지는 미리 확인해 둔 검색어로 넣는다. 카카오맵이 다른 곳으로 알아들으면(좌표가 300m 넘게 다르면) 그 결과는 쓰지 않는다.
  const route = async (place, origin = place.q) => {
    try {
      const raw = await fetchTransit(origin, dest, now, getCall);
      const r = parseRoute(raw);
      return { place, raw, ...r, min: r.time ? minutes(r.time) : 0, ok: Boolean(r.time && r.sp && km(r.sp, place) < 0.3), err: false };
    } catch (e) {
      logError('recommend.route', e);
      return { place, raw: '', ok: false, err: true };
    }
  };
  const seeds = dorm ? DORM_SEEDS : SEEDS;
  let seed = await route(seeds[0]);
  if (!seed.ep && !isDestNotFound(seed.raw)) seed = await route(seeds[1]);
  if (!seed.ep) {
    if (isDestNotFound(seed.raw)) {
      return `통근 기준 주택군 추천 실패: 카카오맵에서 '${dest}'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.`;
    }
    if (!seed.err && isNoRoute(seed.raw)) {
      return `통근 기준 주택군 추천 실패: 카카오맵에서 '${dest}'까지 가는 대중교통 경로를 찾지 못했습니다.`;
    }
    return down;
  }
  const byDistance = (list) => [...list].sort((a, b) => km(a, seed.ep) - km(b, seed.ep));
  let eligible = LIST;
  let picks;
  if (resolvedGender === 'M') {
    eligible = LIST.filter((h) => !isWomenOnly(h));
    picks = byDistance(eligible).slice(0, NEAR);
  } else if (resolvedGender === 'F') {
    eligible = LIST.filter((h) => !isMenOnly(h));
    picks = byDistance(eligible).slice(0, NEAR);
  } else if (dorm) {
    // 성별을 모르면 기숙사형은 성별용도와 상관없이 가까운 곳을 조회하고 줄마다 성별용도를 적는다
    picks = byDistance(LIST).slice(0, NEAR);
  } else {
    const open = byDistance(LIST.filter(isMixed)).slice(0, NEAR);
    const women = byDistance(LIST.filter(isWomenOnly))[0] ?? null;
    const men = byDistance(LIST.filter(isMenOnly))[0] ?? null;
    const limitDist = open.length ? km(open.at(-1), seed.ep) : Infinity;
    picks = [
      ...open,
      ...(women && km(women, seed.ep) < limitDist ? [women] : []),
      ...(men && km(men, seed.ep) < limitDist ? [men] : []),
    ];
  }
  let sh = null;
  let shTotal = 0;
  try {
    const shList = byDistance(shUpcoming(await shPlan(now), now).filter((r) => SH_SITES[r.site]).map((r) => ({ ...r, ...SH_SITES[r.site] })));
    shTotal = shList.length;
    sh = shList[0] ?? null;
  } catch (e) {
    logError('recommend.sh', e);
    /* SH 계획을 못 받으면 참고 줄만 뺀다 */
  }
  const [routes, shRoute] = await Promise.all([
    Promise.all(picks.map((h) => (h === seed.place ? seed : route(h)))),
    sh ? route(sh, sh.site) : null,
  ]);
  // 시간이 같으면 청년 매입임대는 호수가 많은 곳을 앞에 둔다. 기숙사형 층별 주택군의 호수는 남녀를 합친 수라 견주지 않고 거리순 그대로 둔다.
  const ranked = routes.filter((r) => r.ok && r.min > 0).sort((a, b) => a.min - b.min || (dorm ? 0 : b.place.n - a.place.n));
  if (!ranked.length) return `통근 기준 주택군 추천 실패: 카카오맵에서 '${dest}'까지 가는 대중교통 경로를 찾지 못했습니다.`;
  const item = (r, label) => {
    const h = r.place;
    return [
      dorm
        ? `${label} ${h.name} | 대중교통 ${r.time}${r.distance ? `, ${r.distance}` : ''} | ${h.n}호 | ${h.sex} | 전용 ${span(h.area, String)}㎡ | 월임대료 ${span(h.rent, man)}만 원`
        : `${label} ${h.name} | 대중교통 ${r.time}${r.distance ? `, ${r.distance}` : ''} | ${h.n}호 | 전용 ${span(h.area, String)}㎡ | 월임대료 1순위 ${span(h.r1, man)}만 원, 2·3순위 ${span(h.r2, man)}만 원`,
      `${h.addr}${h.near ? ` (카카오맵에 건물이 없어 같은 길의 '${h.near}'에서 잰 시간)` : ''}${r.link ? ` | 경로 보기: ${shorten(r.link)}` : ''}`,
    ].join('\n');
  };
  // 성별을 모르는 청년 매입임대만 여성전용 주택군을 순위에 넣지 않고 따로 적는다
  const split = !resolvedGender && !dorm;
  const top = split ? ranked.filter((r) => isMixed(r.place)).slice(0, 3) : ranked.slice(0, 3);
  const forWomen = split ? (ranked.find((r) => isWomenOnly(r.place)) ?? null) : null;
  const forMen = split ? (ranked.find((r) => isMenOnly(r.place)) ?? null) : null;
  const header = top.length
    ? `통근 기준 주택군 추천: ${seed.to ?? dest}까지 대중교통이 빠른 순 (카카오맵, ${stamp(now)} 조회, 조회 시각에 따라 달라짐)`
    : `통근 기준 주택군 추천: ${seed.to ?? dest} 기준 성별 전용 주택군만 조회됨 (카카오맵, ${stamp(now)} 조회, 조회 시각에 따라 달라짐)`;
  const gLabel = resolvedGender === 'M' ? '남성' : resolvedGender === 'F' ? '여성' : null;
  const scopeText = gLabel
    ? `${LIST.length}곳 가운데 ${gLabel} 신청 가능한 ${eligible.length}곳 중 도착지와 직선거리가 가까운 ${picks.length}곳`
    : `${LIST.length}곳 가운데 도착지와 직선거리가 가까운 ${picks.length}곳`;
  // 답을 마크다운으로 그리는 화면에서도 줄이 붙지 않게, 목록 표기를 쓰지 않고 덩어리 사이를 한 줄씩 띄운다.
  const lines = [
    header,
    ...top.map((r, i) => item(r, `${i + 1}위`)),
    ...(forWomen ? [item(forWomen, '여성만 신청할 수 있는 주택군:')] : []),
    ...(forMen ? [item(forMen, '남성만 신청할 수 있는 주택군:')] : []),
    dorm
      ? `고른 방법: ${DORM_LIST_SOURCE}의 주택군 ${scopeText}의 대중교통 시간을 조회했습니다. 주택군은 한 곳만 신청할 수 있고, 성별용도가 본인과 다른 주택에 신청하면 부적격입니다(공고문 1쪽). 임대보증금은 60만 원이고, 주택목록은 계약 시점에 바뀔 수 있습니다(공급주택목록).`
      : `고른 방법: ${LIST_SOURCE}의 주택군 ${scopeText}의 대중교통 시간을 조회했습니다. 주택군은 한 곳만 신청할 수 있습니다(공고문 1쪽). 임대보증금은 1순위 100만 원, 2·3순위 200만 원이고, 주택목록은 계약 시점에 바뀔 수 있습니다(공급주택목록).`,
  ];
  if (shRoute?.ok && shRoute.min > 0) lines.push(`참고: SH 청년안심주택 공급 예정 단지 가운데 위치를 확인한 ${shTotal}곳에서 가장 가까운 곳은 ${sh.site}(${sh.month}월 예정, ${sh.units}호)이고 대중교통 ${shRoute.time}입니다. (${SH_SOURCE})`);
  return lines.join('\n\n');
}

// 도전숙은 살 곳이 한 건물이므로 그 건물에서 통근할 곳까지의 대중교통 시간을 낸다. 판정 답 뒤에 그대로 붙는다. 어떤 경우에도 오류를 내지 않는다.
async function dojeonCommute(rawDest, now) {
  if (blank(rawDest)) return `통근 시간 조회 안 함: 통근하거나 통학할 곳을 학교, 직장, 역 이름으로 적으면 ${DOJEON.name}에서 걸리는 대중교통 시간을 알려 드립니다.`;
  const dest = cleanPlace(rawDest);
  let raw;
  try {
    raw = await fetchTransit(DOJEON.origin, dest, now);
  } catch (e) {
    logError('dojeon.route', e);
    return '통근 시간 조회 실패: 카카오맵 조회 서버가 응답하지 않았습니다. 위 판정에는 영향이 없습니다.';
  }
  const r = parseRoute(raw);
  if (isDestNotFound(raw)) return `통근 시간 조회 실패: 카카오맵에서 '${dest}'의 위치를 찾지 못했습니다. 역이나 학교 이름으로 다시 적어 주세요.`;
  if (!r.time) return `통근 시간 조회 실패: 카카오맵에서 ${DOJEON.name}에서 '${dest}'까지 가는 대중교통 경로를 찾지 못했습니다.`;
  if (r.sp && km(r.sp, DOJEON) > 0.5) return '통근 시간 조회 실패: 카카오맵이 도전숙 위치를 다른 곳으로 찾았습니다. 위 판정에는 영향이 없습니다.';
  return [
    `통근 시간: ${DOJEON.name} → ${r.to ?? dest}: 대중교통 ${r.time}${r.distance ? `, ${r.distance}` : ''} (카카오맵, ${stamp(now)} 조회, 조회 시각에 따라 달라짐)`,
    `${DOJEON.addr}${r.link ? ` | 경로 보기: ${shorten(r.link)}` : ''}`,
  ].join('\n\n');
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function handle(request) {
  if (process.env.MCP_API_KEY && !safeEqual(request.headers.get('x-api-key'), process.env.MCP_API_KEY)) return json(401, { error: 'unauthorized' });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } }); // 세션도 서버 발신 스트림도 없다
  let rpc;
  try { rpc = await request.json(); } catch { rpc = null; }
  if (!rpc || Array.isArray(rpc) || typeof rpc.method !== 'string') return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  if (rpc.id === undefined) return new Response(null, { status: 202 }); // 알림
  const ok = (result) => json(200, { jsonrpc: '2.0', id: rpc.id, result });
  const fail = (code, message) => json(200, { jsonrpc: '2.0', id: rpc.id, error: { code, message } });
  switch (rpc.method) {
    case 'initialize':
      return ok({ protocolVersion: rpc.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'ziptalk-tools', version: '1.4.0' } });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const a = rpc.params?.arguments && typeof rpc.params.arguments === 'object' ? rpc.params.arguments : {};
      const tools = {
        [TOOLS[0].name]: () => commute(a.origin, a.destination),
        [TOOLS[1].name]: () => schedule(a.confirm),
        [TOOLS[2].name]: () => noticeStatus(a.notice),
        [TOOLS[3].name]: () => notices(),
        [TOOLS[4].name]: () => recommend(a.destination, Date.now(), a.gender),
      };
      const run = Object.hasOwn(tools, rpc.params?.name) ? tools[rpc.params.name] : undefined;
      if (!run) return fail(-32602, `Unknown tool: ${rpc.params?.name}`);
      try {
        return ok({ content: [{ type: 'text', text: await run() }] });
      } catch (e) {
        logError('tools/call', e);
        return fail(-32603, 'Internal error');
      }
    }
    default:
      return fail(-32601, `Method not found: ${rpc.method}`);
  }
}

export { handle as GET, handle as POST, handle as DELETE };
