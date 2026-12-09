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

export interface EqSettings {
  bassDb: number;
  trebleDb: number;
  volume: number;
}

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

interface ChannelState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

const DEFAULTS: EqSettings = { bassDb: 0, trebleDb: 0, volume: 100 };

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
  private bass: Biquad;
  private treble: Biquad;
  constructor(private readonly filePath: string | null) {
    this.settings = this.load();
    this.bass = shelf("low", BASS_HZ, this.settings.bassDb);
    this.treble = shelf("high", TREBLE_HZ, this.settings.trebleDb);
  }

  snapshot(): EqSettings {
    return { ...this.settings };
  }

  setBass(db: number): EqSettings {
    this.settings.bassDb = round1(clamp(db, EQ_MIN_DB, EQ_MAX_DB));
    this.bass = shelf("low", BASS_HZ, this.settings.bassDb);
    this.persist();
    return this.snapshot();
  }

  setTreble(db: number): EqSettings {
    this.settings.trebleDb = round1(clamp(db, EQ_MIN_DB, EQ_MAX_DB));
    this.treble = shelf("high", TREBLE_HZ, this.settings.trebleDb);
    this.persist();
    return this.snapshot();
  }

  setVolume(percent: number): EqSettings {
    this.settings.volume = Math.round(clamp(percent, VOLUME_MIN, VOLUME_MAX));
    this.persist();
    return this.snapshot();
  }

  createStream(): Transform {
    const bassL = freshChannel();
    const bassR = freshChannel();
    const trebleL = freshChannel();
    const trebleR = freshChannel();
    let leftover = Buffer.alloc(0);
    const eq = this;
    return new Transform({
      transform(chunk: Buffer, _encoding, callback: TransformCallback) {
        const input = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
        const usable = input.length - (input.length % 4);
        leftover = usable === input.length ? Buffer.alloc(0) : Buffer.from(input.subarray(usable));
        const out = Buffer.allocUnsafe(usable);
        const volume = eq.settings.volume / 100;
        for (let offset = 0; offset < usable; offset += 4) {
          let left = input.readInt16LE(offset) / 32768;
          let right = input.readInt16LE(offset + 2) / 32768;
          left = runBiquad(eq.bass, bassL, left);
          right = runBiquad(eq.bass, bassR, right);
          left = runBiquad(eq.treble, trebleL, left);
          right = runBiquad(eq.treble, trebleR, right);
          left *= volume;
          right *= volume;
          out.writeInt16LE(toInt16(left), offset);
          out.writeInt16LE(toInt16(right), offset + 2);
        }
        callback(null, out);
      },
      flush(callback: TransformCallback) {
        leftover = Buffer.alloc(0);
        callback();
      },
    });
  }

  private load(): EqSettings {
    if (!this.filePath) return { ...DEFAULTS };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<EqSettings>;
      return {
        bassDb: round1(clamp(Number(parsed.bassDb) || 0, EQ_MIN_DB, EQ_MAX_DB)),
        trebleDb: round1(clamp(Number(parsed.trebleDb) || 0, EQ_MIN_DB, EQ_MAX_DB)),
        volume: Math.round(clamp(Number(parsed.volume ?? 100), VOLUME_MIN, VOLUME_MAX)),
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
