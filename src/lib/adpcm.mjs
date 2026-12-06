// Bit-exact IMA-ADPCM codec matching firmware/include/cbv_protocol.h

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

export function encodeAdpcmNibble(sample, state) {
  let step = IMA_STEP_TABLE[state.index];
  let diff = sample - state.predictor;
  let nibble = 0;

  if (diff < 0) {
    nibble = 8;
    diff = -diff;
  }
  let vpdiff = step >> 3;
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

  state.predictor += (nibble & 8) ? -vpdiff : vpdiff;
  if (state.predictor > 32767) state.predictor = 32767;
  else if (state.predictor < -32768) state.predictor = -32768;

  state.index += IMA_INDEX_TABLE[nibble];
  if (state.index < 0) state.index = 0;
  else if (state.index > 88) state.index = 88;

  return nibble & 0x0f;
}

export function decodeAdpcmNibble(nibble, state) {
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

/**
 * Encodes Int16Array into a self-healing 8-byte header + IMA-ADPCM packet
 * identical to cbv_build_adpcm_packet() in firmware/include/cbv_protocol.h.
 */
export function encodeBleAdpcmPacket(pcmSamples, state = { predictor: 0, index: 0 }, seq = 0, frameType = 1, flags = 0) {
  const pairs = Math.floor(pcmSamples.length / 2);
  const packet = Buffer.alloc(8 + pairs);
  packet.writeUInt8(frameType, 0);
  packet.writeUInt16LE(seq & 0xffff, 1);
  packet.writeUInt8(flags & 0xff, 3);
  packet.writeInt16LE(state.predictor, 4);
  packet.writeUInt8(state.index, 6);
  packet.writeUInt8(pairs, 7);

  for (let i = 0; i < pairs; i++) {
    const lo = encodeAdpcmNibble(pcmSamples[i * 2], state);
    const hi = encodeAdpcmNibble(pcmSamples[i * 2 + 1], state);
    packet[8 + i] = lo | (hi << 4);
  }
  return packet;
}

/**
 * Decodes a single self-healing BLE IMA-ADPCM packet into Int16Array PCM samples.
 */
export function decodeBleAdpcmPacket(packetBuf) {
  const buf = Buffer.isBuffer(packetBuf) ? packetBuf : Buffer.from(packetBuf);
  if (buf.length < 8) {
    throw new Error('Invalid BLE ADPCM packet (<8 bytes)');
  }
  const frameType = buf.readUInt8(0);
  const seq = buf.readUInt16LE(1);
  const flags = buf.readUInt8(3);
  const predictor = buf.readInt16LE(4);
  const index = Math.min(88, Math.max(0, buf.readUInt8(6)));
  const pairs = Math.min(buf.readUInt8(7), buf.length - 8);

  const state = { predictor, index };
  const samples = new Int16Array(pairs * 2);
  for (let i = 0; i < pairs; i++) {
    const byte = buf[8 + i];
    samples[i * 2] = decodeAdpcmNibble(byte & 0x0f, state);
    samples[i * 2 + 1] = decodeAdpcmNibble((byte >> 4) & 0x0f, state);
  }

  return { frameType, seq, flags, samples };
}

/**
 * Wraps Int16Array mono PCM samples into a standard 44-byte RIFF WAV Buffer.
 */
export function buildWavFromPcm16(pcmSamples, sampleRate = 16000) {
  const dataBytes = pcmSamples.length * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // Mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < pcmSamples.length; i++) {
    wav.writeInt16LE(pcmSamples[i], 44 + i * 2);
  }
  return wav;
}
