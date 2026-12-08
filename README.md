# 집톡 MCP 서버

집톡(LH 서울 26년 4차 청년 매입임대 신청 전 점검 Agent)이 쓰는 MCP 서버입니다. MCP Streamable HTTP로 도구 네 개를 냅니다. 의존 패키지는 없습니다.

| 도구 | 하는 일 |
|---|---|
| `KakaoMap-GetPublicTransitDirections(origin, destination)` | 카카오 PlayMCP의 카카오맵 대중교통 길찾기를 불러 걸리는 시간, 거리, 카카오맵 링크를 한두 줄로 돌려줍니다 |
| `KakaotalkCal-CreateEvent(confirm)` | `confirm`에 "일정 등록 확인"이 들어 있을 때만 카카오 PlayMCP의 톡캘린더에 청약 신청 기간(코드에 고정된 일정 하나)을 등록합니다. 이미 있으면 다시 등록하지 않습니다 |
| `LH-GetNoticeStatus(notice)` | 공공데이터포털의 LH 분양임대공고문 조회 API를 불러 LH 서울 26년 4차 청년 매입임대 공고의 지금 상태, 게시일, 마감일, 정정공고 표시 여부를 한두 줄로 돌려줍니다 |
| `LH-ListOpenNotices(request)` | 같은 API로 지금 공고 중이거나 접수 중인 LH 청년 관련 공고를 다섯 건까지 공고명, 지역, 상태, 마감일, 링크로 돌려줍니다 |

## 데이터가 가는 곳

- 사용자가 적은 값 가운데 서버 밖으로 나가는 것은 장소 이름 두 개뿐이고, 카카오 PlayMCP(`playmcp.kakao.com`)로만 갑니다.
- 일정 등록은 제목과 시각이 코드에 고정되어 있어 사용자 입력이 일정 내용에 들어가지 않습니다.
- LH 공고 조회는 조회 조건(공고명 "청년", 최근 120일)이 코드에 고정되어 있어 사용자 입력이 공공데이터포털(`apis.data.go.kr`)로 가지 않습니다. 받은 결과는 메모리에 5분 둡니다.
- 토큰 저장소(Upstash Redis REST)에는 PlayMCP 토큰과 잠금만 둡니다. PlayMCP 액세스 토큰이 12시간마다 끝나고 갱신 토큰이 갱신 때마다 바뀌어서, 컨테이너 밖에 두어야 합니다.
- 사용자 입력을 저장하거나 기록하지 않습니다. PlayMCP나 공공데이터포털이 실패해도 오류 대신 안내 문장을 돌려줍니다.

## 실행

```
docker build -t ziptalk-mcp . && docker run -p 8000:8000 -e KV_REST_API_URL=... -e KV_REST_API_TOKEN=... -e DATA_GO_KR_KEY=... ziptalk-mcp
```

- 컨테이너 포트는 8000이고 MCP 주소는 `/mcp`입니다.
- 환경 변수: `KV_REST_API_URL`, `KV_REST_API_TOKEN`(필수), `DATA_GO_KR_KEY`(공공데이터포털 인증키. 없으면 LH 공고 조회 도구가 안내 문장만 돌려줍니다). `MCP_API_KEY`를 두면 `x-api-key` 헤더를 검사합니다.
- 점검: `node test.mjs` (저장소, PlayMCP, LH 공고 조회 API를 흉내 내어 토큰 갱신, 응답 문장, 일정 중복 방지, 공고 조회를 확인합니다)
