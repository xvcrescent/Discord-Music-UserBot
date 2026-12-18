import { Transform, type TransformCallback } from "node:stream";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const EQ_MIN_DB = -10;
export const EQ_MAX_DB = 10;
export const VOLUME_MIN = 0;
export const VOLUME_MAX = 100;

const SAMPLE_RATE = 48000;
const BASS_HZ = 100;
const TREBLE_HZ = 3000;
const SHELF_WIDTH = 0.5;

export const BAND_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const BAND_COUNT = BAND_FREQUENCIES.length;
export const BAND_MIN_DB = -15;
export const BAND_MAX_DB = 15;
export const PREAMP_MIN_DB = -15;
export const PREAMP_MAX_DB = 15;
/** 1-octave spacing: Q = sqrt(2). */
const BAND_Q = Math.SQRT2;
/** Coefficient and gain changes glide over this long, so slider moves never click. */
const GLIDE_MS = 30;

export interface EqSettings {
  bassDb: number;
  trebleDb: number;
  volume: number;
  /** 10-band graphic EQ on/off. Off bypasses the 10 bands and the preamp only. */
  eqEnabled: boolean;
  preampDb: number;
  /** 10 gains in dB, one per BAND_FREQUENCIES entry. */
  bands: number[];
  limiterEnabled: boolean;
}

export type EqPatch = Partial<Omit<EqSettings, "bands">> & { bands?: number[] };

export interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const IDENTITY: Biquad = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

interface ChannelState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

const DEFAULTS: EqSettings = {
  bassDb: 0,
  trebleDb: 0,
  volume: 100,
  eqEnabled: true,
  preampDb: 0,
  bands: Array<number>(BAND_COUNT).fill(0),
  limiterEnabled: false,
};

export function flatBands(): number[] {
  return Array<number>(BAND_COUNT).fill(0);
}

/** RBJ peaking EQ. 0 dB gives the identity filter. */
export function peaking(frequency: number, gainDb: number, q = BAND_Q, sampleRate = SAMPLE_RATE): Biquad {
  if (gainDb === 0) return { ...IDENTITY };
  const a = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * frequency) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / a;
  return {
    b0: (1 + alpha * a) / a0,
    b1: (-2 * cos) / a0,
    b2: (1 - alpha * a) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha / a) / a0,
  };
}

/** Magnitude of a biquad at a frequency, in dB (for tests and docs). */
export function biquadGainDb(c: Biquad, frequency: number, sampleRate = SAMPLE_RATE): number {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * c1 + c.b2 * c2, ni = -(c.b1 * s1 + c.b2 * s2);
  const dr = 1 + c.a1 * c1 + c.a2 * c2, di = -(c.a1 * s1 + c.a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/**
 * Soft-knee peak limiter. Below the knee (0.8) nothing changes; above it the signal is
 * bent smoothly toward 0.98 and can never pass it, so boosted bands do not hard-clip.
 */
export function limitSample(x: number): number {
  const knee = 0.8;
  const ceiling = 0.98;
  const a = Math.abs(x);
  if (a <= knee) return x;
  const y = knee + (ceiling - knee) * Math.tanh((a - knee) / (ceiling - knee));
  return x < 0 ? -y : y;
}

/** A biquad whose coefficients glide from where they are to a new target. */
class GlideFilter {
  cur: Biquad;
  target: Biquad;
  left = freshChannel();
  right = freshChannel();
  constructor(initial: Biquad) {
    this.cur = { ...initial };
    this.target = { ...initial };
  }
  set(target: Biquad): void {
    this.target = target;
  }
  step(amount: number): void {
    const c = this.cur, t = this.target;
    if (c.b0 === t.b0 && c.b1 === t.b1 && c.b2 === t.b2 && c.a1 === t.a1 && c.a2 === t.a2) return;
    c.b0 += (t.b0 - c.b0) * amount;
    c.b1 += (t.b1 - c.b1) * amount;
    c.b2 += (t.b2 - c.b2) * amount;
    c.a1 += (t.a1 - c.a1) * amount;
    c.a2 += (t.a2 - c.a2) * amount;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** RBJ audio EQ cookbook shelf, slope S from ffmpeg's default width 0.5. */
function shelf(kind: "low" | "high", frequency: number, gainDb: number): Biquad {
  const a = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * frequency) / SAMPLE_RATE;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = (sin / 2) * Math.sqrt((a + 1 / a) * (1 / SHELF_WIDTH - 1) + 2);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
  let b0: number;
  let b1: number;
  let b2: number;
  let a0: number;
  let a1: number;
  let a2: number;
  if (kind === "low") {
    b0 = a * (a + 1 - (a - 1) * cos + twoSqrtAAlpha);
    b1 = 2 * a * (a - 1 - (a + 1) * cos);
    b2 = a * (a + 1 - (a - 1) * cos - twoSqrtAAlpha);
    a0 = a + 1 + (a - 1) * cos + twoSqrtAAlpha;
    a1 = -2 * (a - 1 + (a + 1) * cos);
    a2 = a + 1 + (a - 1) * cos - twoSqrtAAlpha;
  } else {
    b0 = a * (a + 1 + (a - 1) * cos + twoSqrtAAlpha);
    b1 = -2 * a * (a - 1 + (a + 1) * cos);
    b2 = a * (a + 1 + (a - 1) * cos - twoSqrtAAlpha);
    a0 = a + 1 - (a - 1) * cos + twoSqrtAAlpha;
    a1 = 2 * (a - 1 - (a + 1) * cos);
    a2 = a + 1 - (a - 1) * cos - twoSqrtAAlpha;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function freshChannel(): ChannelState {
  return { x1: 0, x2: 0, y1: 0, y2: 0 };
}

function runBiquad(filter: Biquad, state: ChannelState, x: number): number {
  const y = filter.b0 * x + filter.b1 * state.x1 + filter.b2 * state.x2 - filter.a1 * state.y1 - filter.a2 * state.y2;
  state.x2 = state.x1;
  state.x1 = x;
  state.y2 = state.y1;
  state.y1 = y;
  return y;
}

export class Equalizer {
  private settings: EqSettings;
  private bass: GlideFilter;
  private treble: GlideFilter;
  private bands: GlideFilter[];
  constructor(private readonly filePath: string | null) {
    this.settings = this.load();
    this.bass = new GlideFilter(shelf("low", BASS_HZ, this.settings.bassDb));
    this.treble = new GlideFilter(shelf("high", TREBLE_HZ, this.settings.trebleDb));
    this.bands = BAND_FREQUENCIES.map((f, i) => new GlideFilter(peaking(f, this.settings.bands[i]!)));
  }

  snapshot(): EqSettings {
    return { ...this.settings, bands: [...this.settings.bands] };
  }

  setBass(db: number): EqSettings {
    return this.update({ bassDb: db });
  }

  setTreble(db: number): EqSettings {
    return this.update({ trebleDb: db });
  }

  setVolume(percent: number): EqSettings {
    return this.update({ volume: percent });
  }

  /**
   * Change any subset of the settings. Values are clamped and rounded (0.1 dB, whole %).
   * \`bands\` replaces all 10 bands. Streams that are already running pick the change up
   * on their next samples, gliding over GLIDE_MS.
   */
  update(patch: EqPatch): EqSettings {
    const s = this.settings;
    if (patch.bassDb !== undefined) s.bassDb = round1(clamp(patch.bassDb, EQ_MIN_DB, EQ_MAX_DB));
    if (patch.trebleDb !== undefined) s.trebleDb = round1(clamp(patch.trebleDb, EQ_MIN_DB, EQ_MAX_DB));
    if (patch.volume !== undefined) s.volume = Math.round(clamp(patch.volume, VOLUME_MIN, VOLUME_MAX));
    if (patch.preampDb !== undefined) s.preampDb = round1(clamp(patch.preampDb, PREAMP_MIN_DB, PREAMP_MAX_DB));
    if (patch.eqEnabled !== undefined) s.eqEnabled = patch.eqEnabled;
    if (patch.limiterEnabled !== undefined) s.limiterEnabled = patch.limiterEnabled;
    if (patch.bands !== undefined) s.bands = patch.bands.map((db) => round1(clamp(db, BAND_MIN_DB, BAND_MAX_DB)));
    this.bass.set(shelf("low", BASS_HZ, s.bassDb));
    this.treble.set(shelf("high", TREBLE_HZ, s.trebleDb));
    this.bands.forEach((filter, i) => filter.set(peaking(BAND_FREQUENCIES[i]!, s.bands[i]!)));
    this.persist();
    return this.snapshot();
  }

  createStream(): Transform {
    let leftover = Buffer.alloc(0);
    const eq = this;
    // Each stream starts settled at the current settings (no glide from old values).
    const bass = new GlideFilter(eq.bass.target);
    const treble = new GlideFilter(eq.treble.target);
    const bands = eq.bands.map((b) => new GlideFilter(b.target));
    let eqMix = eq.settings.eqEnabled ? 1 : 0;
    let preamp = 10 ** (eq.settings.preampDb / 20);
    let volume = eq.settings.volume / 100;
    const glide = 1 - Math.exp(-1 / ((GLIDE_MS / 1000) * SAMPLE_RATE / 3));
    return new Transform({
      transform(chunk: Buffer, _encoding, callback: TransformCallback) {
        const input = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
        const usable = input.length - (input.length % 4);
        leftover = usable === input.length ? Buffer.alloc(0) : Buffer.from(input.subarray(usable));
        const out = Buffer.allocUnsafe(usable);
        const s = eq.settings;
        bass.set(eq.bass.target);
        treble.set(eq.treble.target);
        bands.forEach((b, i) => b.set(eq.bands[i]!.target));
        const mixTarget = s.eqEnabled ? 1 : 0;
        const preampTarget = 10 ** (s.preampDb / 20);
        const volumeTarget = s.volume / 100;
        for (let offset = 0; offset < usable; offset += 4) {
          bass.step(glide);
          treble.step(glide);
          for (const b of bands) b.step(glide);
          eqMix += (mixTarget - eqMix) * glide;
          preamp += (preampTarget - preamp) * glide;
          volume += (volumeTarget - volume) * glide;

          let left = input.readInt16LE(offset) / 32768;
          let right = input.readInt16LE(offset + 2) / 32768;
          left = runBiquad(bass.cur, bass.left, left);
          right = runBiquad(bass.cur, bass.right, right);
          left = runBiquad(treble.cur, treble.left, left);
          right = runBiquad(treble.cur, treble.right, right);

          // 10-band EQ + preamp, crossfaded by eqMix so on/off is click-free.
          if (eqMix > 0.0005) {
            let eqL = left;
            let eqR = right;
            for (const b of bands) {
              eqL = runBiquad(b.cur, b.left, eqL);
              eqR = runBiquad(b.cur, b.right, eqR);
            }
            eqL *= preamp;
            eqR *= preamp;
            left += (eqL - left) * eqMix;
            right += (eqR - right) * eqMix;
          } else {
            // Keep the band filters' state warm while bypassed.
            for (const b of bands) {
              runBiquad(b.cur, b.left, left);
              runBiquad(b.cur, b.right, right);
            }
          }

          left *= volume;
          right *= volume;
          if (s.limiterEnabled) {
            left = limitSample(left);
            right = limitSample(right);
          }
          out.writeInt16LE(toInt16(left), offset);
          out.writeInt16LE(toInt16(right), offset + 2);
        }
        callback(null, out);
      },
      flush(callback: TransformCallback) {
        leftover = Buffer.alloc(0);
        callback(null);
      },
    });
  }

  private load(): EqSettings {
    if (!this.filePath) return { ...DEFAULTS };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<Omit<EqSettings, "bands">> & { bands?: unknown };
      const bands = flatBands();
      if (Array.isArray(parsed.bands)) {
        for (let i = 0; i < BAND_COUNT; i += 1) {
          const value = Number(parsed.bands[i]);
          bands[i] = Number.isFinite(value) ? round1(clamp(value, BAND_MIN_DB, BAND_MAX_DB)) : 0;
        }
      }
      const preamp = Number(parsed.preampDb);
      // Old files without the new fields load the defaults, so they sound exactly as before.
      return {
        bassDb: round1(clamp(Number(parsed.bassDb) || 0, EQ_MIN_DB, EQ_MAX_DB)),
        trebleDb: round1(clamp(Number(parsed.trebleDb) || 0, EQ_MIN_DB, EQ_MAX_DB)),
        volume: Math.round(clamp(Number(parsed.volume ?? 100), VOLUME_MIN, VOLUME_MAX)),
        eqEnabled: typeof parsed.eqEnabled === "boolean" ? parsed.eqEnabled : true,
        preampDb: Number.isFinite(preamp) ? round1(clamp(preamp, PREAMP_MIN_DB, PREAMP_MAX_DB)) : 0,
        bands,
        limiterEnabled: parsed.limiterEnabled === true,
      };
    } catch {
      return { ...DEFAULTS };
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.settings));
  }
}

function toInt16(sample: number): number {
  const scaled = Math.round(sample * 32767);
  if (scaled > 32767) return 32767;
  if (scaled < -32768) return -32768;
  return scaled;
}

function knob(value: number, min: number, max: number): string {
  const slots = 21;
  const index = Math.round(((value - min) / (max - min)) * (slots - 1));
  let bar = "";
  for (let i = 0; i < slots; i += 1) bar += i === index ? "●" : "▱";
  return bar;
}

function signed(value: number): string {
  const rounded = round1(value);
  if (rounded > 0) return `+${rounded}`;
  return String(rounded);
}

export function formatEqualizer(settings: EqSettings): string {
  return [
    "Equalizer",
    "```",
    `Bass    ${knob(settings.bassDb, EQ_MIN_DB, EQ_MAX_DB)}  ${signed(settings.bassDb)} dB`,
    `Treble  ${knob(settings.trebleDb, EQ_MIN_DB, EQ_MAX_DB)}  ${signed(settings.trebleDb)} dB`,
    `Volume  ${knob(settings.volume, VOLUME_MIN, VOLUME_MAX)}  ${settings.volume}%`,
    "```",
    "Set a level with `bass +3`, `treble -2`, `volume 70`, `bass up`, or `volume down`.",
    `Bass and treble go from ${EQ_MIN_DB} to +${EQ_MAX_DB} dB. Volume goes from 0 to 100.`,
  ].join("\n");
}
