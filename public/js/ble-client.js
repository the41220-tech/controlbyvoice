// Web Bluetooth GATT Client for M5Stack ControlByVoice Firmware
// Matches firmware/include/cbv_protocol.h bit-for-bit

const CBV_SERVICE_UUID    = '19b10000-e8f2-537e-4f6c-d104768a1214';
const CBV_CHAR_AUDIO_UUID = '19b10001-e8f2-537e-4f6c-d104768a1214';
const CBV_CHAR_CTRL_UUID  = '19b10002-e8f2-537e-4f6c-d104768a1214';

const IMA_INDEX_TABLE = [
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
];

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

function decodeAdpcmNibble(nibble, state) {
  const step = IMA_STEP_TABLE[state.index];
  let vpdiff = step >> 3;
  if (nibble & 4) vpdiff += step;
  if (nibble & 2) vpdiff += step >> 1;
  if (nibble & 1) vpdiff += step >> 2;

  state.predictor += (nibble & 8) ? -vpdiff : vpdiff;
  if (state.predictor > 32767) state.predictor = 32767;
  else if (state.predictor < -32768) state.predictor = -32768;

  state.index += IMA_INDEX_TABLE[nibble & 0x0f];
  if (state.index < 0) state.index = 0;
  else if (state.index > 88) state.index = 88;
  return state.predictor;
}

export function pcmChunksToWavBlob(chunks, sampleRate = 16000) {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;
  const dataBytes = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(offset, c[i], true);
      offset += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export class M5BleClient {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.device = null;
    this.server = null;
    this.audioChar = null;
    this.ctrlChar = null;

    this.liveChunks = [];
    this.rollingChunks = [];
    this.rollingSamples = 0;
    this.totalLiveSamples = 0;
    this.currentMode = 'normal';
    this.currentSdFile = '';

    this.sdSyncChunks = [];
    this.sdSyncTargetFile = '';
    this.sdSyncResolve = null;
    this.pendingSdFiles = [];
  }

  isSupported() {
    return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  }

  isConnected() {
    return Boolean(this.device?.gatt?.connected);
  }

  async connect() {
    if (!this.isSupported()) {
      throw new Error('현재 브라우저는 Web Bluetooth를 지원하지 않습니다 (Android/PC Chrome 또는 Edge 권장).');
    }
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [CBV_SERVICE_UUID] }, { namePrefix: 'ControlByVoice' }],
      optionalServices: [CBV_SERVICE_UUID],
    });
    this.device.addEventListener('gattserverdisconnected', () => {
      this.cb.onConnectionChange?.(false, null);
    });

    this.server = await this.device.gatt.connect();
    const service = await this.server.getPrimaryService(CBV_SERVICE_UUID);
    this.audioChar = await service.getCharacteristic(CBV_CHAR_AUDIO_UUID);
    this.ctrlChar = await service.getCharacteristic(CBV_CHAR_CTRL_UUID);

    await this.audioChar.startNotifications();
    this.audioChar.addEventListener('characteristicvaluechanged', (e) => this._onAudioPacket(e));

    await this.ctrlChar.startNotifications();
    this.ctrlChar.addEventListener('characteristicvaluechanged', (e) => this._onCtrlPacket(e));

    this.cb.onConnectionChange?.(true, { name: this.device.name });
    await this.sendCommand({ cmd: 'status' });
  }

  async disconnect() {
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect();
    }
  }

  async sendCommand(obj) {
    if (!this.ctrlChar || !this.isConnected()) return;
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    await this.ctrlChar.writeValue(bytes);
  }

  async acknowledgeSyncedFile(sdFile) {
    if (!sdFile) return;
    await this.sendCommand({ cmd: 'ack', file: sdFile });
  }

  async syncAllPendingSdFiles() {
    await this.sendCommand({ cmd: 'sd_list' });
    await new Promise((r) => setTimeout(r, 450));
    const files = [...this.pendingSdFiles];
    const results = [];

    for (const item of files) {
      this.sdSyncChunks = [];
      this.sdSyncTargetFile = item.file;
      const wavBlob = await new Promise(async (resolve) => {
        this.sdSyncResolve = resolve;
        await this.sendCommand({ cmd: 'sd_sync', file: item.file });
        setTimeout(() => {
          if (this.sdSyncResolve) {
            this.sdSyncResolve(pcmChunksToWavBlob(this.sdSyncChunks));
            this.sdSyncResolve = null;
          }
        }, 45_000);
      });
      const sampleCount = this.sdSyncChunks.reduce((acc, c) => acc + c.length, 0);
      results.push({
        file: item.file,
        wavBlob,
        durationSec: sampleCount / 16000,
      });
    }
    return results;
  }

  _onAudioPacket(event) {
    const dv = event.target.value;
    if (!dv || dv.byteLength < 8) return;

    const frameType = dv.getUint8(0);
    const flags = dv.getUint8(3);
    const predictor = dv.getInt16(4, true);
    const index = Math.min(88, Math.max(0, dv.getUint8(6)));
    const pairs = Math.min(dv.getUint8(7), dv.byteLength - 8);

    const state = { predictor, index };
    const pcm = new Int16Array(pairs * 2);
    let sumSq = 0;

    for (let i = 0; i < pairs; i++) {
      const b = dv.getUint8(8 + i);
      const s0 = decodeAdpcmNibble(b & 0x0f, state);
      const s1 = decodeAdpcmNibble((b >> 4) & 0x0f, state);
      pcm[i * 2] = s0;
      pcm[i * 2 + 1] = s1;
      sumSq += s0 * s0 + s1 * s1;
    }

    if (frameType === 0x02) {
      // SD Card sync frame
      this.sdSyncChunks.push(pcm);
      if ((flags & 0x80) && this.sdSyncResolve) {
        const resolve = this.sdSyncResolve;
        this.sdSyncResolve = null;
        resolve(pcmChunksToWavBlob(this.sdSyncChunks));
      }
      return;
    }

    // Frame 0x01: Real-time M5 mic audio
    if (flags & 0x01) this.currentMode = 'agy';
    this.liveChunks.push(pcm);
    this.rollingChunks.push(pcm);
    this.rollingSamples += pcm.length;
    this.totalLiveSamples += pcm.length;

    const rms = Math.sqrt(sumSq / Math.max(1, pcm.length)) / 12000;
    this.cb.onAudioLevel?.(Math.min(1, rms), this.totalLiveSamples / 16000);

    // Every 20 seconds (320,000 samples @ 16kHz), emit a live chunk for instant rolling transcription!
    if (this.rollingSamples >= 16000 * 20) {
      const chunkWav = pcmChunksToWavBlob(this.rollingChunks, 16000);
      const chunkSec = this.rollingSamples / 16000;
      this.rollingChunks = [];
      this.rollingSamples = 0;
      this.cb.onLiveChunk?.(chunkWav, chunkSec);
    }
  }

  _onCtrlPacket(event) {
    const text = new TextDecoder().decode(event.target.value);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg.evt === 'status') {
      this.cb.onDeviceStatus?.(msg);
    } else if (msg.evt === 'start') {
      this.liveChunks = [];
      this.rollingChunks = [];
      this.rollingSamples = 0;
      this.totalLiveSamples = 0;
      this.currentMode = msg.mode === 'agy' ? 'agy' : 'normal';
      this.currentSdFile = msg.file || '';
      this.cb.onRemoteStart?.({ mode: this.currentMode, file: this.currentSdFile });
    } else if (msg.evt === 'stop') {
      // Send only the remaining tail chunk (or full audio if <20s) alongside prefilled live chunks
      const tailChunks = this.rollingChunks.length ? this.rollingChunks : this.liveChunks;
      const wavBlob = pcmChunksToWavBlob(tailChunks, 16000);
      const durationSec = (msg.ms ? msg.ms / 1000 : this.totalLiveSamples / 16000);
      this.cb.onRemoteStop?.({
        wavBlob,
        fullWavBlob: pcmChunksToWavBlob(this.liveChunks, 16000),
        hadRollingChunks: this.totalLiveSamples >= 16000 * 20,
        mode: msg.mode === 'agy' ? 'agy' : this.currentMode,
        durationSec,
        sdFile: msg.file || this.currentSdFile,
      });
      this.liveChunks = [];
      this.rollingChunks = [];
      this.rollingSamples = 0;
      this.totalLiveSamples = 0;
    } else if (msg.evt === 'sd_list') {
      this.pendingSdFiles = Array.isArray(msg.files) ? msg.files : [];
      this.cb.onSdList?.(this.pendingSdFiles);
    } else if (msg.evt === 'sd_sync_done' && this.sdSyncResolve) {
      const resolve = this.sdSyncResolve;
      this.sdSyncResolve = null;
      resolve(pcmChunksToWavBlob(this.sdSyncChunks, 16000));
    }
  }
}
