#pragma once
#include <stdint.h>
#include <stddef.h>

// BLE GATT Identifiers (Shared with public/js/ble-client.js)
#define CBV_DEVICE_NAME        "ControlByVoice-M5"
#define CBV_SERVICE_UUID       "19b10000-e8f2-537e-4f6c-d104768a1214"
#define CBV_CHAR_AUDIO_UUID    "19b10001-e8f2-537e-4f6c-d104768a1214"
#define CBV_CHAR_CTRL_UUID     "19b10002-e8f2-537e-4f6c-d104768a1214"

// Frame types on CBV_CHAR_AUDIO_UUID
#define CBV_FRAME_LIVE_ADPCM   0x01
#define CBV_FRAME_SD_ADPCM     0x02

// Frame bit flags
#define CBV_FLAG_NORMAL        0x00
#define CBV_FLAG_AGY_PRIORITY  0x01
#define CBV_FLAG_SD_EOF        0x80

// 320 samples @ 16kHz = 20ms audio frame -> 160 IMA-ADPCM bytes + 8 header bytes = 168 bytes
#define CBV_PCM_FRAME_SAMPLES  320
#define CBV_ADPCM_BYTES        (CBV_PCM_FRAME_SAMPLES / 2)
#define CBV_PACKET_HEADER_SIZE 8
#define CBV_MAX_PACKET_SIZE    (CBV_PACKET_HEADER_SIZE + CBV_ADPCM_BYTES)

struct CbvAdpcmState {
  int32_t predictor = 0;
  int32_t index = 0;
};

static const int16_t CBV_IMA_INDEX_TABLE[16] = {
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
};

static const int16_t CBV_IMA_STEP_TABLE[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
};

inline uint8_t cbv_encode_nibble(int16_t sample, CbvAdpcmState &st) {
  int32_t step = CBV_IMA_STEP_TABLE[st.index];
  int32_t diff = sample - st.predictor;
  uint8_t nibble = 0;

  if (diff < 0) {
    nibble = 8;
    diff = -diff;
  }
  int32_t vpdiff = (step >> 3);
  if (diff >= step) {
    nibble |= 4;
    diff -= step;
    vpdiff += step;
  }
  step >>= 1;
  if (diff >= step) {
    nibble |= 2;
    diff -= step;
    vpdiff += step;
  }
  step >>= 1;
  if (diff >= step) {
    nibble |= 1;
    vpdiff += step;
  }

  if (nibble & 8) st.predictor -= vpdiff;
  else st.predictor += vpdiff;

  if (st.predictor > 32767) st.predictor = 32767;
  else if (st.predictor < -32768) st.predictor = -32768;

  st.index += CBV_IMA_INDEX_TABLE[nibble];
  if (st.index < 0) st.index = 0;
  else if (st.index > 88) st.index = 88;

  return nibble & 0x0F;
}

/**
 * Self-healing BLE packet encoder:
 * Embeds predictor + step index in the 8-byte header BEFORE encoding samples,
 * so lost BLE notifications on a busy street never corrupt subsequent audio!
 */
inline size_t cbv_build_adpcm_packet(
    uint8_t frameType,
    uint16_t seq,
    uint8_t flags,
    const int16_t *pcm,
    size_t sampleCount,
    CbvAdpcmState &state,
    uint8_t *outPacket) {
  size_t pairs = sampleCount / 2;
  int16_t initPred = (int16_t)state.predictor;
  uint8_t initIdx = (uint8_t)state.index;

  outPacket[0] = frameType;
  outPacket[1] = (uint8_t)(seq & 0xFF);
  outPacket[2] = (uint8_t)((seq >> 8) & 0xFF);
  outPacket[3] = flags;
  outPacket[4] = (uint8_t)(initPred & 0xFF);
  outPacket[5] = (uint8_t)((initPred >> 8) & 0xFF);
  outPacket[6] = initIdx;
  outPacket[7] = (uint8_t)pairs;

  for (size_t i = 0; i < pairs; ++i) {
    uint8_t lo = cbv_encode_nibble(pcm[i * 2], state);
    uint8_t hi = cbv_encode_nibble(pcm[i * 2 + 1], state);
    outPacket[CBV_PACKET_HEADER_SIZE + i] = (uint8_t)(lo | (hi << 4));
  }
  return CBV_PACKET_HEADER_SIZE + pairs;
}

// Standard 44-byte RIFF WAV header writer for 16-bit mono PCM on 32GB microSD
inline void cbv_write_wav_header(uint8_t *hdr, uint32_t pcmDataBytes, uint32_t sampleRate) {
  uint32_t riffSize = 36 + pcmDataBytes;
  uint32_t byteRate = sampleRate * 2;
  const uint8_t tmpl[44] = {
    'R','I','F','F',
    (uint8_t)(riffSize), (uint8_t)(riffSize >> 8), (uint8_t)(riffSize >> 16), (uint8_t)(riffSize >> 24),
    'W','A','V','E',
    'f','m','t',' ',
    16, 0, 0, 0,
    1, 0,          // PCM = 1
    1, 0,          // Channels = 1 (Mono)
    (uint8_t)(sampleRate), (uint8_t)(sampleRate >> 8), (uint8_t)(sampleRate >> 16), (uint8_t)(sampleRate >> 24),
    (uint8_t)(byteRate), (uint8_t)(byteRate >> 8), (uint8_t)(byteRate >> 16), (uint8_t)(byteRate >> 24),
    2, 0,          // BlockAlign = 2
    16, 0,         // BitsPerSample = 16
    'd','a','t','a',
    (uint8_t)(pcmDataBytes), (uint8_t)(pcmDataBytes >> 8), (uint8_t)(pcmDataBytes >> 16), (uint8_t)(pcmDataBytes >> 24)
  };
  for (int i = 0; i < 44; ++i) hdr[i] = tmpl[i];
}
