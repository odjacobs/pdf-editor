/// Sound objects (ISO 32000-1, 13.3) turned into WAV files, which a webview
/// can play. Their samples are stored most significant byte first; WAV wants
/// least significant first, with 8-bit samples unsigned and wider ones signed.

export interface SoundSamples {
  /** Samples per second. */
  rate: number;
  channels: number;
  /** Bits in each sample. */
  bits: number;
  /** /E: Raw (unsigned), Signed, muLaw or ALaw. */
  encoding: string;
  data: Uint8Array;
}

/** G.711 mu-law to a 16-bit sample. */
function muLaw(byte: number): number {
  const u = ~byte & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return u & 0x80 ? 0x84 - t : t - 0x84;
}

/** G.711 A-law to a 16-bit sample. */
function aLaw(byte: number): number {
  const a = byte ^ 0x55;
  const segment = (a & 0x70) >> 4;
  let t = (a & 0x0f) << 4;
  if (segment === 0) t += 8;
  else t = (t + 0x108) << (segment - 1);
  return a & 0x80 ? t : -t;
}

/** A WAV file of linear samples already in WAV's own layout. */
function wav(rate: number, channels: number, bits: number, data: Uint8Array): Uint8Array {
  // A chunk of odd length is padded to an even one.
  const out = new Uint8Array(44 + data.length + (data.length & 1));
  const view = new DataView(out.buffer);
  const text = (at: number, value: string) => out.set([...value].map((c) => c.charCodeAt(0)), at);
  const frame = channels * (bits / 8);
  text(0, "RIFF");
  view.setUint32(4, out.length - 8, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * frame, true);
  view.setUint16(32, frame, true);
  view.setUint16(34, bits, true);
  text(36, "data");
  view.setUint32(40, data.length, true);
  out.set(data, 44);
  return out;
}

export function soundToWav({ rate, channels, bits, encoding, data }: SoundSamples): Uint8Array {
  const hz = Math.round(rate);
  if (!(hz > 0 && hz < 1_000_000) || !(channels >= 1 && channels <= 16)) throw new Error("This sound does not have correct playback data.");
  if (encoding === "muLaw" || encoding === "ALaw") {
    if (bits !== 8) throw new Error(`The program cannot play a ${encoding} sound with ${bits}-bit samples.`);
    const decode = encoding === "muLaw" ? muLaw : aLaw;
    const whole = data.length - (data.length % channels);
    const out = new Uint8Array(whole * 2);
    const view = new DataView(out.buffer);
    for (let i = 0; i < whole; i++) view.setInt16(i * 2, decode(data[i]), true);
    return wav(hz, channels, 16, out);
  }
  if (![8, 16, 24, 32].includes(bits) || (encoding !== "Raw" && encoding !== "Signed")) {
    throw new Error(`The program cannot play this type of sound (${bits}-bit ${encoding}).`);
  }
  const size = bits / 8;
  const length = data.length - (data.length % (size * channels));
  const out = new Uint8Array(length);
  // Turning unsigned into signed, or signed bytes into unsigned ones, is flipping the top bit.
  const flip = (bits === 8) === (encoding === "Signed") ? 0x80 : 0;
  for (let i = 0; i < length; i += size) {
    for (let b = 0; b < size; b++) out[i + b] = data[i + size - 1 - b];
    out[i + size - 1] ^= flip;
  }
  return wav(hz, channels, bits, out);
}
