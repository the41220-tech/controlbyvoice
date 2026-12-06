// Browser / Smartphone Microphone 16kHz Mono WAV Recorder with 20s Rolling Live Stream
import { pcmChunksToWavBlob } from './ble-client.js';

export class WebMicRecorder {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.stream = null;
    this.audioCtx = null;
    this.sourceNode = null;
    this.processorNode = null;
    this.recording = false;

    this.allChunks = [];
    this.rollingChunks = [];
    this.rollingSamples = 0;
    this.totalSamples = 0;
    this.hadRolling = false;
  }

  isRecording() {
    return this.recording;
  }

  async start() {
    if (this.recording) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    const actualRate = this.audioCtx.sampleRate;
    this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
    this.processorNode = this.audioCtx.createScriptProcessor(4096, 1, 1);

    this.allChunks = [];
    this.rollingChunks = [];
    this.rollingSamples = 0;
    this.totalSamples = 0;
    this.hadRolling = false;
    this.recording = true;

    this.processorNode.onaudioprocess = (e) => {
      if (!this.recording) return;
      const input = e.inputBuffer.getChannelData(0);
      const ratio = actualRate / 16000;
      const outLen = Math.floor(input.length / ratio);
      const pcm = new Int16Array(outLen);
      let sumSq = 0;

      for (let i = 0; i < outLen; i++) {
        const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
        const v = s < 0 ? s * 0x8000 : s * 0x7fff;
        pcm[i] = v;
        sumSq += s * s;
      }

      this.allChunks.push(pcm);
      this.rollingChunks.push(pcm);
      this.rollingSamples += pcm.length;
      this.totalSamples += pcm.length;

      const rms = Math.sqrt(sumSq / Math.max(1, outLen));
      this.cb.onAudioLevel?.(Math.min(1, rms * 3.2), this.totalSamples / 16000);

      if (this.rollingSamples >= 16000 * 20) {
        this.hadRolling = true;
        const chunkWav = pcmChunksToWavBlob(this.rollingChunks, 16000);
        const sec = this.rollingSamples / 16000;
        this.rollingChunks = [];
        this.rollingSamples = 0;
        this.cb.onLiveChunk?.(chunkWav, sec);
      }
    };

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.audioCtx.destination);
  }

  async stop() {
    if (!this.recording) return null;
    this.recording = false;

    try {
      this.processorNode?.disconnect();
      this.sourceNode?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
      await this.audioCtx?.close();
    } catch {
      // Ignore cleanup errors
    }

    const tailChunks = this.hadRolling ? this.rollingChunks : this.allChunks;
    const tailWavBlob = pcmChunksToWavBlob(tailChunks, 16000);
    const fullWavBlob = pcmChunksToWavBlob(this.allChunks, 16000);
    const durationSec = this.totalSamples / 16000;

    return {
      tailWavBlob,
      fullWavBlob,
      hadRollingChunks: this.hadRolling,
      durationSec,
    };
  }
}
