#include <Arduino.h>
#include <Preferences.h>
#include <SPI.h>
#include <SD.h>
#include <M5Unified.h>
#include <NimBLEDevice.h>
#include <FastLED.h>
#include "cbv_protocol.h"

#ifndef CBV_SAMPLE_RATE
#define CBV_SAMPLE_RATE 16000
#endif

// M5Capsule / StampS3 onboard WS2812 RGB LED pin (GPIO21) & battery power latch (GPIO46)
static constexpr int CAPSULE_HOLD_PIN = 46;
static constexpr int STAMPS3_LED_PIN  = 21;
static CRGB statusLed[1];
static bool hasRgbLed = false;

struct SdPinProfile {
  int sck;
  int miso;
  int mosi;
  int cs;
  const char *boardName;
};

static SdPinProfile gBoard = { 14, 39, 12, 11, "M5Capsule" };
static bool gSdReady = false;
static bool gSdWriteError = false;
static bool gBleConnected = false;
static bool gIsRecording = false;
static bool gAgyPriority = false;

static uint16_t gSeq = 0;
static uint32_t gRecStartMs = 0;
static uint32_t gWavBytesWritten = 0;
static uint32_t gRecCounter = 0;
static String gCurrentSessionId = "";
static String gCurrentWavPath = "";
static File gWavFile;
static CbvAdpcmState gAdpcmState;

// Double-buffered 20ms (320 samples) capture blocks for glitch-free recording
static int16_t gPcmBufA[CBV_PCM_FRAME_SAMPLES];
static int16_t gPcmBufB[CBV_PCM_FRAME_SAMPLES];
static bool gUseBufA = true;
static bool gBufPrimed = false;
static uint8_t gBlePacket[CBV_MAX_PACKET_SIZE];

static NimBLEServer *gServer = nullptr;
static NimBLECharacteristic *gAudioChar = nullptr;
static NimBLECharacteristic *gCtrlChar = nullptr;

// Deferred command queue from BLE write callback (synchronized across NimBLE & loop tasks)
static portMUX_TYPE gCmdMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool gCmdStartPending = false;
static volatile bool gCmdStartAgy = false;
static volatile bool gCmdStopPending = false;
static volatile bool gCmdStatusPending = false;
static volatile bool gCmdSdListPending = false;
static char gCmdAckFile[64] = {0};
static char gCmdSyncFile[64] = {0};

// Forward declarations
void startRecording(bool agyPriority);
void stopRecording();
void sendStatusJson();
void sendSdPendingList();
void syncSdFileOverBle(const String &path);
void archivePendingFile(const String &path);
void updateIndicators();

void setLedColor(const CRGB &c) {
  if (hasRgbLed) {
    statusLed[0] = c;
    FastLED.show();
  }
}

void playFeedbackTone(uint16_t freq1, uint16_t dur1, uint16_t freq2 = 0, uint16_t dur2 = 0) {
  if (M5.Speaker.isEnabled()) {
    M5.Mic.end();
    M5.Speaker.begin();
    M5.Speaker.setVolume(140);
    M5.Speaker.tone(freq1, dur1);
    delay(dur1 + 20);
    if (freq2 > 0) {
      M5.Speaker.tone(freq2, dur2);
      delay(dur2 + 20);
    }
    M5.Speaker.end();
  } else if (M5.getBoard() == m5::board_t::board_M5Capsule) {
    tone(2, freq1, dur1);
    delay(dur1 + 20);
    if (freq2 > 0) {
      tone(2, freq2, dur2);
      delay(dur2 + 20);
    }
    noTone(2);
  }
}

SdPinProfile detectBoardPins() {
  switch (M5.getBoard()) {
    case m5::board_t::board_M5Capsule:
      return { 14, 39, 12, 11, "M5Capsule" };
    case m5::board_t::board_M5Cardputer:
    case m5::board_t::board_M5CardputerADV:
      return { 40, 39, 14, 12, "M5Cardputer" };
    case m5::board_t::board_M5StackCoreS3:
    case m5::board_t::board_M5StackCoreS3SE:
      return { 36, 35, 37, 4, "M5CoreS3" };
    case m5::board_t::board_M5StackCore2:
      return { 18, 38, 23, 4, "M5Core2" };
    default:
      return { 14, 39, 12, 11, "M5GenericS3" };
  }
}

int countPendingSdFiles() {
  if (!gSdReady) return 0;
  File dir = SD.open("/pending");
  if (!dir || !dir.isDirectory()) return 0;
  int count = 0;
  File f = dir.openNextFile();
  while (f) {
    if (!f.isDirectory() && String(f.name()).endsWith(".wav")) count++;
    f = dir.openNextFile();
  }
  return count;
}

void drawScreenHud(const char *headline) {
  if (M5.Display.width() == 0) return;
  M5.Display.fillScreen(gIsRecording ? (gAgyPriority ? TFT_NAVY : TFT_MAROON) : TFT_BLACK);
  M5.Display.setTextColor(TFT_WHITE);
  M5.Display.setTextSize(1);
  M5.Display.setCursor(8, 8);
  M5.Display.printf("ControlByVoice [%s]\n", gBoard.boardName);
  M5.Display.printf("BLE: %s | Bat: %d%%\n", gBleConnected ? "Connected" : "Advertising", M5.Power.getBatteryLevel());
  M5.Display.printf("SD: %s (Pending: %d)\n\n", gSdReady ? "32GB OK" : "No Card", countPendingSdFiles());
  M5.Display.setTextSize(2);
  M5.Display.println(headline);
}

void notifyCtrlJson(const String &json) {
  Serial.println(json);
  if (gBleConnected && gCtrlChar) {
    gCtrlChar->setValue((uint8_t *)json.c_str(), json.length());
    gCtrlChar->notify();
  }
}

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *pServer, ble_gap_conn_desc *desc) override {
    gBleConnected = true;
    pServer->updateConnParams(desc->conn_handle, 6, 12, 0, 200); // Low-latency 7.5ms-15ms interval
    gCmdStatusPending = true;
  }
  void onDisconnect(NimBLEServer *pServer) override {
    gBleConnected = false;
    NimBLEDevice::startAdvertising();
    updateIndicators();
  }
};

// Minimal JSON string value helper without dynamic heap fragmentation
String extractJsonField(const String &src, const char *key) {
  String pat = String("\"") + key + "\":\"";
  int idx = src.indexOf(pat);
  if (idx < 0) return "";
  int start = idx + pat.length();
  int end = src.indexOf("\"", start);
  if (end < 0) return "";
  return src.substring(start, end);
}

class CtrlCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *pChar) override {
    std::string raw = pChar->getValue();
    String msg = String(raw.c_str());
    String cmd = extractJsonField(msg, "cmd");
    if (cmd == "start") {
      bool agy = (extractJsonField(msg, "mode") == "agy");
      portENTER_CRITICAL(&gCmdMux);
      gCmdStartAgy = agy;
      gCmdStartPending = true;
      portEXIT_CRITICAL(&gCmdMux);
    } else if (cmd == "stop") {
      portENTER_CRITICAL(&gCmdMux);
      gCmdStopPending = true;
      portEXIT_CRITICAL(&gCmdMux);
    } else if (cmd == "status") {
      portENTER_CRITICAL(&gCmdMux);
      gCmdStatusPending = true;
      portEXIT_CRITICAL(&gCmdMux);
    } else if (cmd == "sd_list") {
      portENTER_CRITICAL(&gCmdMux);
      gCmdSdListPending = true;
      portEXIT_CRITICAL(&gCmdMux);
    } else if (cmd == "ack") {
      String f = extractJsonField(msg, "file");
      portENTER_CRITICAL(&gCmdMux);
      strncpy(gCmdAckFile, f.c_str(), sizeof(gCmdAckFile) - 1);
      gCmdAckFile[sizeof(gCmdAckFile) - 1] = '\0';
      portEXIT_CRITICAL(&gCmdMux);
    } else if (cmd == "sd_sync") {
      String f = extractJsonField(msg, "file");
      portENTER_CRITICAL(&gCmdMux);
      strncpy(gCmdSyncFile, f.c_str(), sizeof(gCmdSyncFile) - 1);
      gCmdSyncFile[sizeof(gCmdSyncFile) - 1] = '\0';
      portEXIT_CRITICAL(&gCmdMux);
    }
  }
};

void initBle() {
  NimBLEDevice::init(CBV_DEVICE_NAME);
  NimBLEDevice::setSecurityAuth(true, false, true);
  NimBLEDevice::setMTU(247);
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);

  gServer = NimBLEDevice::createServer();
  gServer->setCallbacks(new ServerCallbacks());

  NimBLEService *svc = gServer->createService(CBV_SERVICE_UUID);
  gAudioChar = svc->createCharacteristic(CBV_CHAR_AUDIO_UUID, NIMBLE_PROPERTY::NOTIFY);
  gCtrlChar = svc->createCharacteristic(
      CBV_CHAR_CTRL_UUID,
      NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::READ_ENC |
      NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_ENC |
      NIMBLE_PROPERTY::NOTIFY);
  gCtrlChar->setCallbacks(new CtrlCallbacks());

  svc->start();

  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  adv->addServiceUUID(CBV_SERVICE_UUID);
  adv->setScanResponse(true);
  adv->start();
}

void initSdCard() {
  Preferences prefs;
  prefs.begin("cbv", true);
  gRecCounter = prefs.getUInt("rec_seq", 0);
  prefs.end();

  SPI.begin(gBoard.sck, gBoard.miso, gBoard.mosi, gBoard.cs);
  if (SD.begin(gBoard.cs, SPI, 20000000)) {
    gSdReady = true;
    if (!SD.exists("/pending")) SD.mkdir("/pending");
    if (!SD.exists("/archive")) SD.mkdir("/archive");
  } else {
    gSdReady = false;
  }
}

void updateIndicators() {
  if (gIsRecording) {
    setLedColor(gAgyPriority ? CRGB(0, 190, 255) : CRGB(255, 65, 0));
    drawScreenHud(gAgyPriority ? "REC [AGY CMD]" : "REC [VOICE]");
  } else if (gBleConnected) {
    setLedColor(CRGB(0, 140, 60));
    drawScreenHud("READY (BLE)");
  } else {
    setLedColor(CRGB(20, 20, 40));
    drawScreenHud("IDLE (SD READY)");
  }
}

void sendStatusJson() {
  uint64_t freeMB = gSdReady ? (SD.totalBytes() - SD.usedBytes()) / (1024ULL * 1024ULL) : 0;
  String json = String("{\"evt\":\"status\",\"board\":\"") + gBoard.boardName +
                "\",\"rec\":" + (gIsRecording ? "true" : "false") +
                ",\"mode\":\"" + (gAgyPriority ? "agy" : "normal") +
                "\",\"bat\":" + String(M5.Power.getBatteryLevel()) +
                ",\"sdReady\":" + (gSdReady ? "true" : "false") +
                ",\"sdErr\":" + (gSdWriteError ? "true" : "false") +
                ",\"sdFreeMB\":" + String((uint32_t)freeMB) +
                ",\"sdPending\":" + String(countPendingSdFiles()) + "}";
  if (gCtrlChar) gCtrlChar->setValue((uint8_t *)json.c_str(), json.length());
  notifyCtrlJson(json);
  updateIndicators();
}

void processCompletedPcmFrame(const int16_t *pcmFrame) {
  if (gWavFile) {
    size_t pcmBytes = CBV_PCM_FRAME_SAMPLES * sizeof(int16_t);
    size_t written = gWavFile.write((const uint8_t *)pcmFrame, pcmBytes);
    gWavBytesWritten += written;
    if (written != pcmBytes) {
      gSdWriteError = true;
    }
  }

  if (gBleConnected && gAudioChar) {
    uint8_t flags = gAgyPriority ? CBV_FLAG_AGY_PRIORITY : CBV_FLAG_NORMAL;
    size_t pktLen = cbv_build_adpcm_packet(
        CBV_FRAME_LIVE_ADPCM,
        gSeq++,
        flags,
        pcmFrame,
        CBV_PCM_FRAME_SAMPLES,
        gAdpcmState,
        gBlePacket);
    gAudioChar->setValue(gBlePacket, pktLen);
    gAudioChar->notify();
  }
}

void startRecording(bool agyPriority) {
  if (gIsRecording) return;

  gAgyPriority = agyPriority;
  if (agyPriority) {
    playFeedbackTone(880, 70, 1320, 110); // Crisp high chime for agy command mode
  } else {
    playFeedbackTone(660, 80, 880, 80);   // Standard start chime
  }

  auto micCfg = M5.Mic.config();
  micCfg.sample_rate = CBV_SAMPLE_RATE;
  micCfg.stereo = false;
  micCfg.magnification = 16;
  micCfg.noise_filter_level = 64;
  M5.Mic.config(micCfg);
  M5.Mic.begin();

  gRecStartMs = millis();
  gSeq = 0;
  gWavBytesWritten = 0;
  gSdWriteError = false;
  gUseBufA = true;
  gBufPrimed = false;
  gAdpcmState = CbvAdpcmState{};

  Preferences prefs;
  prefs.begin("cbv", false);
  gRecCounter = prefs.getUInt("rec_seq", gRecCounter) + 1;

  if (gSdReady) {
    char nameBuf[64];
    const char *prefix = gAgyPriority ? "REC_AGY" : "REC";
    do {
      snprintf(nameBuf, sizeof(nameBuf), "/pending/%s_%05lu_%lu.wav",
               prefix, (unsigned long)gRecCounter, (unsigned long)(gRecStartMs / 1000));
      if (!SD.exists(nameBuf)) {
        String arch = String(nameBuf);
        arch.replace("/pending/", "/archive/");
        if (!SD.exists(arch)) break;
      }
      gRecCounter++;
    } while (true);
    prefs.putUInt("rec_seq", gRecCounter);
    gCurrentWavPath = String(nameBuf);
    gWavFile = SD.open(gCurrentWavPath, FILE_WRITE);
    if (gWavFile) {
      uint8_t blankHdr[44];
      cbv_write_wav_header(blankHdr, 0, CBV_SAMPLE_RATE);
      if (gWavFile.write(blankHdr, 44) != 44) gSdWriteError = true;
    } else {
      gSdWriteError = true;
    }
  } else {
    prefs.putUInt("rec_seq", gRecCounter);
    gCurrentWavPath = "";
  }
  prefs.end();

  gCurrentSessionId = String("m5-") + String(gRecStartMs) + "-" + String(gRecCounter);
  gIsRecording = true;
  updateIndicators();

  String evt = String("{\"evt\":\"start\",\"sid\":\"") + gCurrentSessionId +
               "\",\"mode\":\"" + (gAgyPriority ? "agy" : "normal") +
               "\",\"file\":\"" + gCurrentWavPath +
               "\",\"bat\":" + String(M5.Power.getBatteryLevel()) + "}";
  notifyCtrlJson(evt);
}

void stopRecording() {
  if (!gIsRecording) return;
  gIsRecording = false;

  // Drain any in-flight DMA frame before closing microphone and finalizing WAV
  if (gBufPrimed) {
    while (M5.Mic.isRecording()) {
      delay(1);
    }
    const int16_t *lastFilled = gUseBufA ? gPcmBufB : gPcmBufA;
    processCompletedPcmFrame(lastFilled);
    gBufPrimed = false;
  }
  M5.Mic.end();

  uint32_t durMs = millis() - gRecStartMs;
  if (gWavFile) {
    uint8_t finalHdr[44];
    cbv_write_wav_header(finalHdr, gWavBytesWritten, CBV_SAMPLE_RATE);
    gWavFile.seek(0);
    if (gWavFile.write(finalHdr, 44) != 44) gSdWriteError = true;
    gWavFile.flush();
    gWavFile.close();
  }

  playFeedbackTone(880, 70, 520, 100);

  String evt = String("{\"evt\":\"stop\",\"sid\":\"") + gCurrentSessionId +
               "\",\"mode\":\"" + (gAgyPriority ? "agy" : "normal") +
               "\",\"ms\":" + String(durMs) +
               ",\"bytes\":" + String(gWavBytesWritten) +
               ",\"sdErr\":" + (gSdWriteError ? "true" : "false") +
               ",\"file\":\"" + gCurrentWavPath +
               "\",\"sdPending\":" + String(countPendingSdFiles()) + "}";
  notifyCtrlJson(evt);
  updateIndicators();
}

void archivePendingFile(const String &path) {
  if (!gSdReady || path.length() == 0 || !SD.exists(path)) return;
  String archivePath = path;
  archivePath.replace("/pending/", "/archive/");
  SD.rename(path, archivePath);
  sendStatusJson();
}

void sendSdPendingList() {
  int count = 0;
  if (gSdReady) {
    File dir = SD.open("/pending");
    while (dir) {
      File f = dir.openNextFile();
      if (!f) break;
      String n = String(f.name());
      if (!f.isDirectory() && n.endsWith(".wav")) {
        if (!n.startsWith("/")) n = "/pending/" + n;
        else if (!n.startsWith("/pending/")) n = "/pending" + n;
        const char *modeStr = (n.indexOf("/REC_AGY_") >= 0) ? "agy" : "normal";
        notifyCtrlJson(String("{\"evt\":\"sd_item\",\"file\":\"") + n +
                       "\",\"mode\":\"" + modeStr +
                       "\",\"bytes\":" + String((uint32_t)f.size()) + "}");
        count++;
        delay(6);
      }
    }
  }
  notifyCtrlJson(String("{\"evt\":\"sd_list_done\",\"count\":") + String(count) + "}");
}

void syncSdFileOverBle(const String &path) {
  if (!gSdReady || !gBleConnected || gIsRecording || !SD.exists(path)) return;
  File f = SD.open(path, FILE_READ);
  if (!f || f.size() <= 44) return;

  bool isAgyFile = path.indexOf("/REC_AGY_") >= 0;
  notifyCtrlJson(String("{\"evt\":\"sd_sync_start\",\"file\":\"") + path +
                 "\",\"mode\":\"" + (isAgyFile ? "agy" : "normal") +
                 "\",\"bytes\":" + String((uint32_t)(f.size() - 44)) + "}");

  f.seek(44); // Skip WAV header
  CbvAdpcmState syncState;
  uint16_t syncSeq = 0;
  int16_t pcmBlock[CBV_PCM_FRAME_SAMPLES];

  while (f.available() && gBleConnected) {
    memset(pcmBlock, 0, sizeof(pcmBlock));
    size_t bytesRead = f.read((uint8_t *)pcmBlock, sizeof(pcmBlock));
    if (bytesRead == 0) break;
    size_t samplesRead = (bytesRead / 2);
    if (samplesRead % 2 != 0) samplesRead++;

    uint8_t flags = (isAgyFile ? CBV_FLAG_AGY_PRIORITY : CBV_FLAG_NORMAL) |
                    ((!f.available()) ? CBV_FLAG_SD_EOF : 0);
    size_t pktLen = cbv_build_adpcm_packet(
        CBV_FRAME_SD_ADPCM, syncSeq++, flags, pcmBlock, samplesRead, syncState, gBlePacket);
    gAudioChar->setValue(gBlePacket, pktLen);
    gAudioChar->notify();
    delay(8); // ~20 KB/s pacing (~2.5x real-time audio speed over BLE)
  }
  f.close();
  notifyCtrlJson(String("{\"evt\":\"sd_sync_done\",\"file\":\"") + path + "\"}");
}

void setup() {
  auto cfg = M5.config();
  cfg.internal_mic = true;
  cfg.internal_spk = true;
  M5.begin(cfg);

  // Critical on M5Capsule: latch GPIO46 HIGH so battery power remains active after WAKE button press
  if (M5.getBoard() == m5::board_t::board_M5Capsule) {
    pinMode(CAPSULE_HOLD_PIN, OUTPUT);
    digitalWrite(CAPSULE_HOLD_PIN, HIGH);
  }

  if (M5.getBoard() == m5::board_t::board_M5Capsule ||
      M5.getBoard() == m5::board_t::board_M5Cardputer) {
    FastLED.addLeds<WS2812, STAMPS3_LED_PIN, GRB>(statusLed, 1);
    FastLED.setBrightness(45);
    hasRgbLed = true;
  }

  Serial.begin(115200);
  gBoard = detectBoardPins();
  initSdCard();
  initBle();
  updateIndicators();
  playFeedbackTone(520, 60, 780, 60);
}

// Multi-click & hold state machine for tactile 1-button operation without looking at the mic
static uint8_t gClickCount = 0;
static uint32_t gLastReleaseMs = 0;
static bool gHoldTriggered = false;

void handlePhysicalButton() {
  // Hold 950ms from idle -> immediate AGY_COMMAND Priority Recording!
  if (!gIsRecording && M5.BtnA.isHolding() && !gHoldTriggered) {
    gHoldTriggered = true;
    gClickCount = 0;
    startRecording(true);
    return;
  }
  if (M5.BtnA.wasReleased()) {
    if (gHoldTriggered) {
      gHoldTriggered = false;
      return;
    }
    if (gIsRecording) {
      // Any press while recording stops cleanly
      gClickCount = 0;
      stopRecording();
      return;
    }
    gClickCount++;
    gLastReleaseMs = millis();
  }

  if (!gIsRecording && gClickCount > 0 && (millis() - gLastReleaseMs) > 320) {
    uint8_t clicks = gClickCount;
    gClickCount = 0;
    if (clicks == 1) {
      startRecording(false); // Single click: Context-routed voice capture
    } else if (clicks == 2) {
      startRecording(true);  // Double click: Explicit agy GitHub command mode
    } else if (clicks >= 3) {
      // Triple click: Clean battery power-off
      playFeedbackTone(780, 60, 390, 120);
      setLedColor(CRGB::Black);
      if (M5.getBoard() == m5::board_t::board_M5Capsule) {
        digitalWrite(CAPSULE_HOLD_PIN, LOW);
      }
      M5.Power.powerOff();
    }
  }
}

void loop() {
  M5.update();
  handlePhysicalButton();

  // Snapshot deferred BLE commands under spinlock
  bool doStart = false, startAgy = false, doStop = false, doStatus = false, doSdList = false;
  char ackPath[64] = {0};
  char syncPath[64] = {0};

  portENTER_CRITICAL(&gCmdMux);
  if (gCmdStartPending) { doStart = true; startAgy = gCmdStartAgy; gCmdStartPending = false; }
  if (gCmdStopPending)  { doStop = true; gCmdStopPending = false; }
  if (gCmdStatusPending){ doStatus = true; gCmdStatusPending = false; }
  if (gCmdSdListPending){ doSdList = true; gCmdSdListPending = false; }
  if (gCmdAckFile[0] != '\0') {
    strncpy(ackPath, gCmdAckFile, sizeof(ackPath) - 1);
    gCmdAckFile[0] = '\0';
  }
  if (gCmdSyncFile[0] != '\0') {
    strncpy(syncPath, gCmdSyncFile, sizeof(syncPath) - 1);
    gCmdSyncFile[0] = '\0';
  }
  portEXIT_CRITICAL(&gCmdMux);

  if (doStart) startRecording(startAgy);
  if (doStop)  stopRecording();
  if (doStatus) sendStatusJson();
  if (doSdList) sendSdPendingList();
  if (ackPath[0] != '\0') archivePendingFile(String(ackPath));
  if (syncPath[0] != '\0') syncSdFileOverBle(String(syncPath));

  // Active recording pipeline: prime next 20ms DMA buffer while processing the completed buffer
  if (gIsRecording) {
    int16_t *nextTarget = gUseBufA ? gPcmBufA : gPcmBufB;
    const int16_t *completedBuf = gUseBufA ? gPcmBufB : gPcmBufA;
    if (M5.Mic.record(nextTarget, CBV_PCM_FRAME_SAMPLES, CBV_SAMPLE_RATE)) {
      gUseBufA = !gUseBufA;
      if (!gBufPrimed) {
        gBufPrimed = true;
      } else {
        while (M5.Mic.isRecording() > 1) {
          delay(1);
        }
        processCompletedPcmFrame(completedBuf);
      }
    }
  } else {
    delay(10);
  }
}
