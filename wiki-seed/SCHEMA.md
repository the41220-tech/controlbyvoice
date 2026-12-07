# ControlByVoice — LLM Wiki Schema (Karpathy 3-Layer Pattern)

이 폴더(`Trio/`)는 소형 M5Stack 마이크와 스마트폰 Web Bluetooth 브릿지를 통해 수집된 모든 삶의 음성 기록을 **원문 손실 없이 축적(Layer 1)**하고, **상호 연결된 마크다운 지식베이스로 편찬(Layer 2)**하며, **GitHub에 연결된 `agy`(Antigravity)에게 음성 명령을 전달·수행**하는 자가 증식형 **LLM Wiki**입니다.

---

## 1. 3-Layer 디렉터리 규율

1. **Layer 1 — 불변 원천 자료 (`raw/`)**
   - `raw/RAW-YYYYMMDD-HHMMSS-<slug>.md`: 실시간 전사 직후 적재되는 원문 및 오디오/메타데이터 기록.
   - **절대 원칙**: AI나 에이전트는 `raw/` 파일의 전사 원문을 요약으로 덮어쓰거나 삭제하지 않는다. 모든 편찬 문서는 반드시 원본 `[[RAW-...]]` 링크를 출처로 남긴다.
2. **Layer 2 — 편찬된 지식 위키 (`index.md`, `log.md`, `wiki/`)**
   - `index.md`: 위키 전체의 지도. 인물, 프로젝트(및 연결된 GitHub `owner/repo` 매핑), 최근 핵심 문서 링크를 유지한다. **실시간 정체 판별 라우터가 매 녹음마다 가장 먼저 읽는 컨텍스트 문서**이다.
   - `log.md`: 시간 역순(최신 상단)으로 기록되는 음성 인제스트 및 `agy` 실행 원장.
   - `wiki/meetings/`: 회의록 (참석자, 핵심 결정사항, 후속 할 일)
   - `wiki/memos/`: 개인 메모 및 아이디어 캡처
   - `wiki/commands/`: `agy`에게 내린 음성 명령 명세 및 실행 완료 리포트 (GitHub PR/브랜치 링크 포함)
   - `wiki/reflections/`: 개인 사색, 철학, 일기, 에세이 단초
   - `wiki/delegations/`: 다른 사람에게 전달·지시할 업무 및 메시지 초안
   - `wiki/people/`: 인물별 누적 컨텍스트 페이지 (`[[이름]]`)
   - `wiki/projects/`: 프로젝트별 누적 맥락 및 GitHub 저장소 연결 정보 (`[[프로젝트명]]`)
3. **Layer 3 — 에이전트 행동 헌법 (`SCHEMA.md`)**
   - 실시간 라우터 LLM과 `agy` 백그라운드 에이전트가 위키를 읽고 갱신할 때 반드시 준수하는 본 문서.

---

## 2. 음성 정체(Intent) 5대 분류 기준

새 녹음본이 들어오면 `index.md`의 인물·프로젝트 컨텍스트와 발화 어조를 결합해 즉시 아래 5가지 중 주 정체(`intent`)를 판별한다. (단, 회의록이나 개인 메모 도중에 `agy`에게 내리는 명령이나 타인 전달 지시가 함께 포함된 경우 부가 항목으로도 동시 추출한다.)

| 코드 | 한글 명칭 | 판별 신호 (컨텍스트 단서) | 위키 적재 경로 |
| :--- | :--- | :--- | :--- |
| `AGY_COMMAND` | **agy 명령** | "앤티그래비티(agy)", 코드/기능/버그/PR/문서 작업 지시, GitHub 저장소 언급, M5 버튼 더블클릭(강제 명령 모드) | `_inbox/commands/` 큐 등록 + `wiki/commands/` |
| `DELEGATION` | **타인 전달 명령** | 특정 인물에게 전달·요청·지시해야 할 사항 ("~에게 전해줘", "~한테 내일까지 달라고 해야지") | `wiki/delegations/` + `wiki/people/` 갱신 |
| `MEETING` | **회의록** | 복수 화자 맥락, 일정/안건/합의사항 논의, 미팅 정리 브리핑 | `wiki/meetings/` + 관련 `people/`, `projects/` |
| `REFLECTION` | **사색** | 내면 성찰, 삶의 방향, 에세이/글감, 감정·철학적 독백 | `wiki/reflections/` |
| `MEMO` | **개인 메모** | 할 일, 쇼핑/생활 기억, 짧은 사실 기록, 아이디어 스냅샷 | `wiki/memos/` |

---

## 3. 마크다운 & `[[WikiLink]]` 작성 규칙

- 음성 녹음으로부터 편찬된 위키 문서(`wiki/meetings/`, `wiki/memos/`, `wiki/commands/`, `wiki/reflections/`, `wiki/delegations/`)는 상단에 전체 YAML Frontmatter(`id`, `entry_id`, `title`, `intent`, `created_at`, `source_raw`, `people`, `projects`, `tags`, `status`)를 포함한다. 인물·프로젝트 누적 문서(`wiki/people/`, `wiki/projects/`)는 경량 Frontmatter(`title`, `intent`)를 사용하며, 루트 마스터 문서(`index.md`, `log.md`, `SCHEMA.md`)는 Frontmatter 없는 순수 마크다운으로 유지한다.
- 문서 간 연결은 표준 옵시디언/OKF 호환 `[[문서이름]]` 표기를 사용한다.
- 인물(`[[홍길동]]`)이나 프로젝트(`[[ControlByVoice]]`)가 언급되면 해당 엔티티 문서 하단 `## 타임라인` 섹션에 날짜와 요약 1줄 및 원본 위키 링크를 누적 추가한다.

---

## 4. `agy` GitHub 원격 명령 프로토콜

1. `AGY_COMMAND` 발생 시 `_inbox/commands/CMD-<id>.json` 티켓이 생성된다 (`status: "queued"`).
2. 연결된 `agy` 예약 트리거(15분 주기)가 깨어나 `queued` 상태 티켓을 `in_progress`로 선점(claim)한다.
3. `agy`는 티켓의 `targetRepo` 필드로 지정된 GitHub 저장소에서 새 브랜치(`voice/<id>`)를 만들고 요청된 코드/문서 작업을 수행·검증한 뒤 커밋 및 PR을 생성한다.
4. 완료 즉시 `wiki/commands/CMD-<id>.md`에 **실행 요약, 변경 파일, 검증 결과, GitHub PR 링크**를 기록하고 `log.md`에 반영하여, 사용자가 귀가 후 웹 관리 화면이나 구글 드라이브에서 즉시 결과를 확인할 수 있게 한다.
