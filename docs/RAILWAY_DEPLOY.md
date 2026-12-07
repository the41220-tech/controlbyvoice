# Railway 통합 배포 및 Google Drive 연동 가이드

`ControlByVoice`는 외부 npm 패키지가 전혀 없는 순수 Node 22 컨테이너(`Dockerfile` + `railway.json`)로 설계되어, 기존 **Railway** 프로젝트에 새 서비스(Service)로 추가하면 약 10초 만에 빌드되며 유휴 메모리 ~45MB만 사용합니다.

---

## 1. Railway 서비스 추가 단계

1. Railway 대시보드 → 사용 중인 프로젝트 열기 → **`+ New` → `GitHub Repo`** 선택 → `the41220-tech/controlbyvoice` 연결
2. **Settings → Networking**에서 `Generate Domain` 클릭 (HTTPS 도메인이 생성되어야 스마트폰 Chrome에서 **Web Bluetooth** 및 **마이크 권한**이 정상 작동합니다).
3. *(권장)* 로컬 오디오 캐시(`data/audio/`)까지 재배포 후에도 유지하려면 **Volumes**에서 `/app/data` 볼륨을 연결하세요. (위키 마크다운, 엔트리 인덱스, 월 예산 원장 `_inbox/budget-ledger.json`은 볼륨이 없어도 Google Drive `Trio/`에서 부팅 시 자동 복원됩니다.)
4. **Variables** 탭에 아래 환경변수를 설정합니다:

| 변수명 | 필수 여부 | 설명 |
| :--- | :---: | :--- |
| `PLEUM_API_KEY` | 필수 | 기존 보유 중인 PleumRouter API 키 (`whisper-large-v3-turbo` 전사 + `gemini-3.5-flash-lite` 분류 동시 처리) |
| `CBV_ACCESS_TOKEN` | **필수 (프로덕션)** | 공개 인터넷 도메인 보호용 액세스 비밀번호 (`NODE_ENV=production`에서는 미설정 시 API가 차단됨; 웹 첫 접속 시 1회 입력하면 브라우저에 저장됨) |
| `GROQ_API_KEY` | 선택 | 설정 시 전사(STT)만 Groq(`$0.04`/시간)로 우선 호출하여 전사 비용을 더욱 절감 |
| `GOOGLE_DRIVE_FOLDER_ID` | 기본 내장 | `1P1uSV3WUrcmGRAlKBQV0x1rRw35h4eDW` (`Trio/` 폴더) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REFRESH_TOKEN` | **권장 (개인 드라이브)** | 개인 Google 계정 My Drive의 `Trio/` 폴더에 파일을 생성·갱신하기 위한 OAuth2 자격증명 (아래 2-A절 참고) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | 선택 (공유 드라이브) | Google Workspace 공유 드라이브(Shared Drive) 사용 시 서비스 계정 JSON 문자열 (아래 2-B절 참고) |
| `DEFAULT_GITHUB_REPO` | 선택 | 기본값 `the41220-tech/controlbyvoice` |

---

## 2. Railway 컨테이너에 Google Drive `Trio/` 쓰기 권한 연결하기

### 방법 A (개인 Google 계정 My Drive 권장): OAuth2 Refresh Token

> 2025년 4월 이후 신규 생성된 GCP 서비스 계정은 개인 My Drive 폴더에서 파일 생성 스토리지 쿼터가 부여되지 않아 `storageQuotaExceeded` 오류가 발생합니다. 개인 계정 드라이브의 `Trio/` 폴더를 쓰실 때는 아래 OAuth2 Refresh Token 방식을 사용하세요.

1. [Google Cloud Console](https://console.cloud.google.com/) → **Google Drive API** 사용 설정(Enable).
2. **API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID 만들기**(웹 애플리케이션, 리디렉션 URI에 `https://developers.google.com/oauthplayground` 추가) 후 `GOOGLE_CLIENT_ID`와 `GOOGLE_CLIENT_SECRET`을 복사합니다.
3. [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/) 우측 상단 톱니바퀴(⚙️) → *Use your own OAuth credentials* 체크 후 Client ID / Secret 입력 → 좌측 스코프에 `https://www.googleapis.com/auth/drive` 입력 후 본인 Google 계정으로 승인 → **Exchange authorization code for tokens** 클릭 후 발급된 `Refresh token`을 Railway의 `GOOGLE_REFRESH_TOKEN`에 등록합니다.

### 방법 B (Google Workspace 공유 드라이브 전용): 서비스 계정 JSON

- 조직의 **공유 드라이브(Shared Drive)** 안에 `Trio/` 폴더를 둔 경우에만 서비스 계정 이메일을 공유 드라이브 멤버(콘텐츠 관리자 이상)로 추가하고 JSON 키 전체를 `GOOGLE_SERVICE_ACCOUNT_JSON`에 등록합니다.

### 동기화 동작 참고
- **부팅 시 전체 복원**: 컨테이너 시작(`wikiStore.init()`) 시 루트 문서(`index.md`, `log.md`, `SCHEMA.md`), `_inbox`(`entries-index.json`, `budget-ledger.json`, `_inbox/commands/`), `raw/`, `wiki/` 전 하위 폴더를 Google Drive `Trio/`에서 로컬 미러로 가져옵니다.
- **실시간 쓰기 반영 & 내구성 재시도**: 서버에서 저장·수정·분류된 파일은 즉시 비동기 아웃박스(`enqueuePush`)에 기록되어 Drive로 업로드되며, 일시 오류로 실패한 항목은 아웃박스에 유지되어 다음 동기화 주기에 자동 재시도됩니다.
- **실행 중 외부 변경 반영**: 실행 중인 서버는 **2분(120초) 주기**로 외부(`agy` 워커 등)에서 갱신되는 `_inbox/commands`, `wiki/commands`, `index.md`, `log.md`를 자동 폴링하며, 그 외 폴더(`wiki/projects`, `wiki/people` 등)를 외부에서 직접 수정한 경우 상단 **[Drive 동기화]** 버튼을 눌러 즉시 반영할 수 있습니다.
