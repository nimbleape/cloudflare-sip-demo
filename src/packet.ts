/**
 * Wire format of the SFU WebSocket media adapters: each binary message is a protobuf
 * `Packet { uint32 sequenceNumber = 1; uint32 timestamp = 2; bytes payload = 5; }`.
 * Hand-rolled because it is three fields. Unknown fields (3 and 4 are unspecified in
 * the docs) are skipped when decoding.
 */

function writeVarint(out: number[], value: number) {
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

export function encodePacket(sequenceNumber: number, timestamp: number, payload: Uint8Array): Uint8Array {
  const head: number[] = [0x08];
  writeVarint(head, sequenceNumber);
  head.push(0x10);
  writeVarint(head, timestamp);
  head.push(0x2a);
  writeVarint(head, payload.length);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

export type Packet = { sequenceNumber: number; timestamp: number; payload: Uint8Array };

export function decodePacket(buf: Uint8Array): Packet | null {
  let pos = 0;
  const readVarint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (pos >= buf.length) throw new RangeError("truncated");
      const byte = buf[pos++];
      result += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return result;
      shift += 7;
    }
  };
  const packet: Packet = { sequenceNumber: 0, timestamp: 0, payload: new Uint8Array(0) };
  try {
    while (pos < buf.length) {
      const tag = readVarint();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (wire === 0) {
        const value = readVarint();
        if (field === 1) packet.sequenceNumber = value;
        else if (field === 2) packet.timestamp = value;
      } else if (wire === 2) {
        const length = readVarint();
        if (pos + length > buf.length) return null;
        if (field === 5) packet.payload = buf.subarray(pos, pos + length);
        pos += length;
      } else if (wire === 5) pos += 4;
      else if (wire === 1) pos += 8;
      else return null;
    }
  } catch {
    return null;
  }
  return packet;
}

/** 48 kHz stereo s16le (interleaved) -> 48 kHz mono s16le, by averaging the channels. */
export function stereoToMono(stereo: Uint8Array): Uint8Array {
  const view = new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength - (stereo.byteLength % 4));
  const out = new Uint8Array((view.byteLength / 4) * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < view.byteLength / 4; i++) {
    outView.setInt16(i * 2, (view.getInt16(i * 4, true) + view.getInt16(i * 4 + 2, true)) >> 1, true);
  }
  return out;
}

/** 48 kHz stereo s16le -> 16 kHz mono s16le: average the two channels, then each group of three samples (a crude low-pass before decimating). */
export function stereo48ToMono16k(stereo: Uint8Array): Uint8Array {
  const view = new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength - (stereo.byteLength % 12));
  const frames = view.byteLength / 4;
  const out = new Uint8Array((frames / 3) * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < frames / 3; i++) {
    let sum = 0;
    for (let k = 0; k < 3; k++) sum += view.getInt16((i * 3 + k) * 4, true) + view.getInt16((i * 3 + k) * 4 + 2, true);
    outView.setInt16(i * 2, Math.trunc(sum / 6), true);
  }
  return out;
}

/** 48 kHz stereo s16le -> 48 kHz mono s16le: average the two channels, no resampling. */
export function stereo48ToMono48k(stereo: Uint8Array): Uint8Array {
  const view = new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength - (stereo.byteLength % 4));
  const frames = view.byteLength / 4;
  const out = new Uint8Array(frames * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) outView.setInt16(i * 2, Math.trunc((view.getInt16(i * 4, true) + view.getInt16(i * 4 + 2, true)) / 2), true);
  return out;
}

/** 48 kHz mono s16le -> 48 kHz stereo s16le (same samples on both channels). */
export function monoToStereo(mono: Uint8Array): Uint8Array {
  const samples = mono.byteLength >> 1;
  const out = new Uint8Array(samples * 4);
  for (let i = 0; i < samples; i++) {
    out[i * 4] = out[i * 4 + 2] = mono[i * 2];
    out[i * 4 + 1] = out[i * 4 + 3] = mono[i * 2 + 1];
  }
  return out;
}

export type G711Law = "alaw" | "ulaw";

function alawSample(byte: number): number {
  const a = byte ^ 0x55;
  let t = (a & 0x0f) << 4;
  const seg = (a & 0x70) >> 4;
  if (seg === 0) t += 8;
  else {
    t += 0x108;
    if (seg > 1) t <<= seg - 1;
  }
  return a & 0x80 ? t : -t;
}

function ulawSample(byte: number): number {
  const u = ~byte & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return u & 0x80 ? 0x84 - t : t - 0x84;
}

/** Guess the law from the idle byte: A-law silence is 0xd5/0x55, mu-law silence is 0xff/0x7f. */
export function guessLaw(payload: Uint8Array): G711Law {
  let a = 0;
  let u = 0;
  for (const b of payload) {
    if (b === 0xd5 || b === 0x55) a++;
    else if (b === 0xff || b === 0x7f) u++;
  }
  return u > a ? "ulaw" : "alaw";
}

/** 8 kHz G.711 -> 16 kHz mono s16le by linear interpolation. `prev` carries the last sample between calls. */
export function g711To16k(payload: Uint8Array, law: G711Law, prev: number): { pcm: Uint8Array; last: number } {
  const decode = law === "alaw" ? alawSample : ulawSample;
  const out = new DataView(new ArrayBuffer(payload.length * 4));
  let last = prev;
  for (let i = 0; i < payload.length; i++) {
    const x = decode(payload[i]);
    out.setInt16(i * 4, (last + x) >> 1, true);
    out.setInt16(i * 4 + 2, x, true);
    last = x;
  }
  return { pcm: new Uint8Array(out.buffer), last };
}
