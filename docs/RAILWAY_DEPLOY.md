# Railway 통합 배포 및 Google Drive 연동 가이드

`ControlByVoice`는 외부 npm 패키지가 전혀 없는 순수 Node 22 컨테이너(`Dockerfile` + `railway.json`)로 설계되어, 기존 **Railway** 프로젝트에 새 서비스(Service)로 추가하면 약 10초 만에 빌드되며 유휴 메모리 ~45MB만 사용합니다.

---

## 1. Railway 서비스 추가 단계

1. Railway 대시보드 → 사용 중인 프로젝트 열기 → **`+ New` → `GitHub Repo`** 선택 → `the41220-tech/controlbyvoice` 연결
2. **Settings → Networking**에서 `Generate Domain` 클릭 (HTTPS 도메인이 생성되어야 스마트폰 Chrome에서 **Web Bluetooth** 및 **마이크 권한**이 정상 작동합니다).
3. **Variables** 탭에 아래 환경변수를 설정합니다:

| 변수명 | 필수 여부 | 설명 |
| :--- | :---: | :--- |
| `PLEUM_API_KEY` | 필수 | 기존 보유 중인 PleumRouter API 키 (`whisper-large-v3-turbo` 전사 + `gemini-3.5-flash-lite` 분류 동시 처리) |
| `GROQ_API_KEY` | 선택 | 설정 시 전사(STT)만 Groq(`$0.04`/시간)로 우선 호출하여 전사 비용을 더욱 절감 |
| `CBV_ACCESS_TOKEN` | 권장 | 본인만 웹 화면 및 업로드를 쓸 수 있도록 비밀번호 문자열 지정 (웹 첫 접속 시 1회 입력하면 폰 브라우저에 저장됨) |
| `GOOGLE_DRIVE_FOLDER_ID` | 기본 내장 | `1P1uSV3WUrcmGRAlKBQV0x1rRw35h4eDW` (`Trio/` 폴더) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | 권장 | Google Cloud 서비스 계정 JSON 문자열 전체 (아래 2절 참고) |
| `DEFAULT_GITHUB_REPO` | 선택 | 기본값 `the41220-tech/controlbyvoice` |

---

## 2. Railway 컨테이너가 Google Drive `Trio/`에 쓰기 권한을 갖는 가장 쉬운 방법

1. [Google Cloud Console](https://console.cloud.google.com/)에서 무료 프로젝트 1개 생성 → **Google Drive API** 사용 설정(Enable).
2. **IAM 및 관리자 → 서비스 계정(Service Accounts)** → 서비스 계정 생성 후 이메일 주소(`xxx@yyy.iam.gserviceaccount.com`) 복사 → **키(Keys) → JSON 키 만들기** 다운로드.
3. Google Drive의 **[Trio/](https://drive.google.com/drive/folders/1P1uSV3WUrcmGRAlKBQV0x1rRw35h4eDW)** 폴더 우클릭 → **공유(Share)** → 방금 복사한 서비스 계정 이메일을 **편집자(Editor)**로 초대!
4. 다운로드한 JSON 파일 내용을 Railway 환경변수 `GOOGLE_SERVICE_ACCOUNT_JSON`에 그대로 붙여넣으면 즉시 실시간 양방향 동기화가 활성화됩니다.
   - *(참고: Antigravity(`agy`) 환경 내부에서는 이미 연결된 Google Drive 플러그인을 통해 별도 키 없이도 `Trio/` 폴더를 직접 읽고 씁니다.)*
