---
id: PROJ-controlbyvoice
title: ControlByVoice
intent: PROJECT
github_repo: the41220-tech/controlbyvoice
aliases:
  - 컨트롤바이보이스
  - 음성녹음기
  - 트리오 위키
  - M5 마이크
tags:
  - hardware
  - m5stack
  - llm-wiki
  - agy
---

# ControlByVoice

소형 M5Stack 마이크(32GB microSD 내장) + 스마트폰 Web Bluetooth 브릿지 + 실시간 전사 및 컨텍스트 정체 판별 + Google Drive(`Trio/`) LLM Wiki + GitHub `agy` 원격 명령 실행 시스템.

## 핵심 구성
- **펌웨어**: `M5Unified` 기반 M5Capsule / Cardputer / CoreS3 자동 감지, IMA-ADPCM BLE 실시간 스트리밍 + 32GB SD카드 무손실 백업
- **서버 & 위키 스튜디오**: Railway 배포용 경량 Node 22 서버 + PleumRouter/Groq `whisper-large-v3-turbo` & `gemini-3.5-flash-lite` 컨텍스트 라우터 (월 예산 2만원 이하 실시간 원화 추적)
- **`agy` 브릿지**: `_inbox/commands/` 큐를 15분 주기로 폴링하여 GitHub 브랜치/PR 자동 생성 및 위키 리포트 적재

## 타임라인
- **2026-12-06**: 프로젝트 초기 아키텍처 및 `Trio/` LLM Wiki 연동 개시 ([[SCHEMA]], [[index]])
