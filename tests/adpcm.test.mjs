import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWavFromPcm16,
  decodeBleAdpcmPacket,
  encodeBleAdpcmPacket,
} from '../src/lib/adpcm.mjs';

test('IMA-ADPCM self-healing BLE packet roundtrip preserves speech waveform & survives packet loss', () => {
  const sampleRate = 16000;
  const frameSamples = 320; // 20ms
  const encState = { predictor: 0, index: 0 };

  // Synthesize 3 consecutive 20ms frames of 440Hz + 880Hz speech-band harmonic wave
  const frames = [0, 1, 2].map((frameIdx) => {
    const pcm = new Int16Array(frameSamples);
    for (let i = 0; i < frameSamples; i++) {
      const t = (frameIdx * frameSamples + i) / sampleRate;
      pcm[i] = Math.round(9000 * Math.sin(2 * Math.PI * 440 * t) + 4000 * Math.sin(2 * Math.PI * 880 * t));
    }
    return pcm;
  });

  const pkt0 = encodeBleAdpcmPacket(frames[0], encState, 0, 1, 0);
  const pkt1 = encodeBleAdpcmPacket(frames[1], encState, 1, 1, 1); //Simulate dropping pkt1!
  const pkt2 = encodeBleAdpcmPacket(frames[2], encState, 2, 1, 1);

  assert.equal(pkt0.length, 8 + 160);
  assert.equal(pkt1.length, 8 + 160);

  // Decode pkt0 and pkt2 WITHOUT pkt1 (simulating BLE street interference packet drop!)
  const dec0 = decodeBleAdpcmPacket(pkt0);
  const dec2 = decodeBleAdpcmPacket(pkt2);

  assert.equal(dec2.seq, 2);
  assert.equal(dec2.flags, 1);
  assert.equal(dec2.samples.length, 320);

  // Compute SNR / normalized correlation on frame 2 despite dropped frame 1
  let errSq = 0;
  let sigSq = 0;
  for (let i = 0; i < frameSamples; i++) {
    const diff = frames[2][i] - dec2.samples[i];
    errSq += diff * diff;
    sigSq += frames[2][i] * frames[2][i];
  }
  const snrDb = 10 * Math.log10(sigSq / Math.max(1, errSq));
  assert.ok(snrDb > 24, `Expected self-healing ADPCM SNR > 24dB after packet drop, got ${snrDb.toFixed(2)}dB`);

  const wav = buildWavFromPcm16(dec0.samples, 16000);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.length, 44 + 320 * 2);
});
