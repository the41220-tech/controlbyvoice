---
name: controlbyvoice-agy-worker
description: Google Drive Trio/_inbox/commands/ 에 적재된 사용자의 길거리 음성 명령(AGY_COMMAND)을 조회하여 대상 GitHub 저장소에 브랜치·코드 변경·PR을 생성하고 Trio/wiki/commands/ 에 실행 리포트를 기록하는 워커 스킬.
---
# ControlByVoice — `agy` 원격 음성 명령 실행 워커

사용자가 야외(길거리)에서 M5Stack 마이크 또는 스마트폰 PWA로 녹음한 음성 중 `AGY_COMMAND`로 판별된 작업 티켓을 수행하여, 사용자가 귀가했을 때 GitHub PR과 위키 리포트를 바로 확인할 수 있게 합니다.

## 실행 절차

1. **대기 중인 음성 명령 확인**
   ```bash
   node /home/antigravity/the41220-tech/controlbyvoice/scripts/agy-inbox.mjs list --queued-only
   ```
   - 결과가 빈 배열(`[]`)이면 **즉시 작업을 종료**합니다.

2. **작업 티켓 선점 (Claim)**
   ```bash
   node /home/antigravity/the41220-tech/controlbyvoice/scripts/agy-inbox.mjs claim <CMD_ID>
   ```

3. **컨텍스트 파악 및 GitHub 코드/문서 작업 수행**
   - `data/wiki/index.md` 및 관련 `data/wiki/wiki/projects/*.md` 문서를 읽어 프로젝트 맥락을 확인합니다.
   - 티켓의 `targetRepo`에서 최신 기본 브랜치를 기준으로 작업 브랜치(`voice/<소문자-cmd-id>`)를 생성합니다.
   - `instruction`과 `acceptanceCriteria`를 구현하고 `npm test` 등 검증을 통과시킵니다.
   - 민감한 개인 음성 원문 전체를 Public GitHub 커밋이나 PR 본문에 노출하지 말고 정제된 엔지니어링 요약만 기재합니다.

4. **커밋 · 푸시 · PR 생성**
   - 변경사항을 커밋·푸시한 뒤 `gh pr create`로 PR을 생성합니다.

5. **실행 완료 리포트 기록 (Google Drive `Trio/` 반영)**
   ```bash
   node /home/antigravity/the41220-tech/controlbyvoice/scripts/agy-inbox.mjs complete <CMD_ID> \
     --branch "voice/<branch>" \
     --pr "<PR_URL>" \
     --summary "<핵심 변경 사항 및 테스트 통과 요약 1~2문장>"
   ```
