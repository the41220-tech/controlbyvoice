# ControlByVoice — M5Stack BLE 녹음기 · 실시간 LLM 위키 · GitHub `agy` 음성 명령 시스템

소형 **M5Stack 마이크(32GB microSD 탑재형)** 버튼 하나로 삶의 모든 음성(회의록 · 개인 메모 · 사색 · 타인 전달 지시 · AI 코딩 명령)을 실시간 전사하고, **Google Drive (`Trio/`)**에 Karpathy 3-Layer **LLM Wiki** 형태로 축적하며, **길거리에서 목소리로 내린 명령을 GitHub에 연결된 `agy`(Antigravity)가 원격 수행해 집에서 PR과 결과 리포트를 바로 확인**할 수 있는 통합 시스템입니다.

---

## 1. 시스템 아키텍처 요약

```
[M5Stack 소형 마이크 + 32GB SD]
   │  (원버튼 녹음: 싱글클릭=자동판별 / 더블클릭·길게누름=agy 명령 우선)
   │  (자가복구형 IMA-ADPCM 16kHz BLE 실시간 스트리밍 + 32GB SD 무손실 백업)
   ▼
[스마트폰 / PC Web Bluetooth PWA + 위키 관리 스튜디오]
   │  (20초 단위 실시간 스트리밍 전사 프리뷰 + 지하철/터널 IndexedDB 오프라인 큐)
   ▼
[Railway 통합 서버 (Node 22 Zero-Dependency)]
   ├─ 1) 실시간 전사 (STT): Groq / PleumRouter `whisper-large-v3-turbo`
   ├─ 2) 컨텍스트 정체 판별: `Trio/index.md` 참조 → `gemini-3.5-flash-lite` 즉시 분류
   │     (`AGY_COMMAND` | `DELEGATION` | `MEETING` | `REFLECTION` | `MEMO`)
   └─ 3) Karpathy 3-Layer LLM Wiki 편찬 & Google Drive (`Trio/`) 실시간 동기화
         ├─ `raw/`              : 불변 전사 원문 보존 (Layer 1)
         ├─ `wiki/`             : 회의·메모·사색·전달사항·인물·프로젝트 `[[위키링크]]` 문서 (Layer 2)
         ├─ `SCHEMA.md`         : 위키 헌법 (Layer 3)
         └─ `_inbox/commands/`  : 비공개 `agy` 음성 명령 작업 티켓 큐
                                      │
                                      ▼ (15분 주기 `agy` 예약 트리거 — 추가 API 비용 0원)
                          [Antigravity (`agy`) 원격 에이전트]
                           → 대상 GitHub 저장소 브랜치 생성 · 코드 수정 · 테스트 · PR 생성
                           → `Trio/wiki/commands/`에 PR 링크 및 실행 완료 리포트 자동 기록!
```

---

## 2. 월 예산 구조 (월 20,000원 이하 + 기존 `agy` 요금제 활용)

- **실시간 전사 (`whisper-large-v3-turbo`)**: Groq 직결 시 시간당 약 **56원** / PleumRouter 단일 키 사용 시에도 원화(`cost.krw`) 실시간 정산 (웹 상단 게이지에 실시간 표시)
- **실시간 정체 판별 & 위키 요약 (`gemini-3.5-flash-lite`)**: 건당 약 **0.1~0.3원**
- **GitHub 코딩 에이전트(`agy`) 실행 & PR 생성**: **0원** (보유 중인 `agy` 요금제 스케줄 트리거 사용)
- **서버 호스팅**: 기존 사용 중인 **Railway**에 경량 Docker 컨테이너(~45MB RAM)로 함께 배포

---

## 3. 디렉터리 구성

- [`firmware/`](./firmware/README.md) — `M5Unified` 보드 자동 감지 펌웨어 (`M5Capsule`, `M5Cardputer`, `M5CoreS3`, `M5Core2` + 32GB microSD + BLE 스트리밍)
- `src/` — Node 22 무의존성 백엔드 (STT, 컨텍스트 라우터, Karpathy 3-Layer 위키 컴파일러, Google Drive 동기화, 원화 예산 원장)
- `public/` — 스마트폰 Web Bluetooth 브릿지 겸 데스크톱 LLM 위키 관리 스튜디오 PWA (인박스, 마크다운 에디터, 지식 그래프, `agy` 명령 센터, 타인 전달 보드)
- `scripts/init-drive-wiki.mjs` — Google Drive `Trio/` 초기 폴더 트리 및 시드 문서 자동 구축
- `scripts/agy-inbox.mjs` — `agy` 예약 트리거가 음성 명령 티켓을 조회(`list`)·선점(`claim`)·완료 보고(`complete`)하는 CLI
- [`docs/RAILWAY_DEPLOY.md`](./docs/RAILWAY_DEPLOY.md) — Railway 배포 및 Google Drive 인증 연결 가이드

---

## 4. 빠른 실행 및 검증

```bash
# 1. 단위 테스트 (자가복구형 BLE IMA-ADPCM 패킷 코덱 검증)
npm test

# 2. Google Drive Trio/ 위키 폴더 트리 초기화
npm run wiki:init-drive

# 3. 로컬/서버 실행 (기본 포트 3400)
npm start
```
