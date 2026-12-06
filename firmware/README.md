# ControlByVoice — M5Stack 소형 마이크 + 32GB microSD 펌웨어

`M5Unified` 런타임 보드 자동 감지(`M5.getBoard()`)를 사용하여 **Atom Echo가 아닌 SD카드 탑재형 M5Stack 보드들**에서 수정 없이 동작합니다.

## 1. 자동 지원 보드 (32GB microSD + 내장 마이크 탑재 모델)

| 모델명 | 특징 (내 보드 확인법) | microSD SPI 핀 (자동 매핑) |
| :--- | :--- | :--- |
| **M5Capsule (`K129`)** *(기본값)* | 흰색 소형 캡슐 형태(40×24mm), 화면 없음, 상단 버튼 + 버저 + 자석 + microSD 슬롯 | `SCK=14, MISO=39, MOSI=12, CS=11` + `G46` 전원 홀드 |
| **M5Cardputer (`K132`)** | 미니 키보드 + 1.14인치 화면 + SPM1423 마이크 + microSD 슬롯 | `SCK=40, MISO=39, MOSI=14, CS=12` |
| **M5Stack CoreS3 / CoreS3-SE** | 2.0인치 정전식 터치 화면 + 듀얼 마이크 + microSD 슬롯 | `SCK=36, MISO=35, MOSI=37, CS=4` |
| **M5Stack Core2** | 2.0인치 터치 화면 + 하단 터치 원형 버튼 3개 + microSD 슬롯 | `SCK=18, MISO=38, MOSI=23, CS=4` |

> 32GB microSD 카드는 **FAT32 포맷**을 권장합니다 (16kHz 16-bit 모노 WAV 기준 **약 290시간** 무손실 녹음 저장 가능).

---

## 2. 눈으로 안 보고 쓰는 원버튼(BtnA) 조작법

길에서 주머니나 옷깃에 달고 화면을 보지 않은 채 부저음과 LED만으로 조작할 수 있도록 설계되어 있습니다.

| 조작 | 동작 | 부저 피드백 & LED 색상 |
| :--- | :--- | :--- |
| **한 번 클릭 (대기 중)** | **일반 녹음 시작** (회의록·메모·사색·전달사항·명령 문맥 자동 판별) | 상승 2음 (`660Hz → 880Hz`) · 주황색(Amber) |
| **두 번 클릭** 또는 **1초 길게 누름** | **`agy` 명령 우선 모드 녹음 시작** (GitHub `agy` 작업 큐로 직행 보장) | 경쾌한 고음 2음 (`880Hz → 1320Hz`) · 시안색(Cyan) |
| **녹음 중 한 번 클릭** | **녹음 종료 & 즉시 전송** (BLE 연결 시 실시간 전사 완료 후 `/archive` 보관, 오프라인 시 `/pending` 대기) | 하강 2음 (`880Hz → 520Hz`) · 초록(BLE 연결) / 남색(대기) |
| **세 번 연속 클릭 (대기 중)** | **배터리 완전 전원 종료** (`GPIO46 LOW` / `powerOff`) | 종료음 (`780Hz → 390Hz`) · 소등 |

---

## 3. 펌웨어 업로드 방법 (PlatformIO)

1. USB-C 케이블로 M5Stack을 PC에 연결합니다.
   - *M5Capsule 다운로드 모드 팁*: 전원이 꺼진 상태에서 내부/측면 `G0` 부트 버튼을 누른 채 USB를 꽂았다가 떼면 다운로드 모드로 진입합니다.
2. 아래 명령 한 줄로 빌드 및 업로드를 수행합니다:

```bash
cd firmware
# M5Capsule 또는 M5Cardputer인 경우:
pio run -e m5capsule -t upload

# CoreS3인 경우: pio run -e m5cores3 -t upload
# Core2인 경우:  pio run -e m5core2 -t upload
```

3. 스마트폰 Chrome(Android) 또는 PC Chrome/Edge에서 배포된 ControlByVoice 웹앱을 열고 **[M5 마이크 BLE 연결]** 버튼을 누르면 `ControlByVoice-M5` 기기가 즉시 페어링됩니다.
