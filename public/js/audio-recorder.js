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
    this.startingPromise = null;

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
    if (this.startingPromise) return this.startingPromise;
    this.startingPromise = this._startInternal().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  async _startInternal() {
    let stream = null;
    let audioCtx = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      const actualRate = audioCtx.sampleRate;
      const sourceNode = audioCtx.createMediaStreamSource(stream);
      const processorNode = audioCtx.createScriptProcessor(4096, 1, 1);

      this.stream = stream;
      this.audioCtx = audioCtx;
      this.sourceNode = sourceNode;
      this.processorNode = processorNode;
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
    } catch (err) {
      this.recording = false;
      this.processorNode = null;
      this.sourceNode = null;
      this.stream = null;
      this.audioCtx = null;
      try {
        stream?.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore track cleanup error
      }
      try {
        await audioCtx?.close();
      } catch {
        // Ignore context close error
      }
      throw err;
    }
  }

  async stop() {
    if (this.startingPromise) {
      try {
        await this.startingPromise;
      } catch {
        return null;
      }
    }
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
    const tailDurationSec = (this.hadRolling ? this.rollingSamples : this.totalSamples) / 16000;

    return {
      tailWavBlob,
      fullWavBlob,
      hadRollingChunks: this.hadRolling,
      durationSec,
      tailDurationSec,
    };
  }
}
