import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BAND_FREQUENCIES,
  Equalizer,
  biquadGainDb,
  limitSample,
  peaking,
} from "../src/audio/equalizer.js";

const RATE = 48000;

function sine(frequency: number, seconds: number, amplitude = 0.2): Buffer {
  const samples = Math.floor(RATE * seconds);
  const buf = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * i) / RATE) * amplitude * 32767);
    buf.writeInt16LE(value, i * 4);
    buf.writeInt16LE(value, i * 4 + 2);
  }
  return buf;
}

function rms(buf: Buffer, fromSec: number, toSec?: number): number {
  const start = Math.floor(RATE * fromSec) * 4;
  const end = toSec === undefined ? buf.length : Math.floor(RATE * toSec) * 4;
  let sum = 0;
  let count = 0;
  for (let offset = start; offset + 3 < end; offset += 4) {
    const sample = buf.readInt16LE(offset) / 32768;
    sum += sample * sample;
    count += 1;
  }
  return Math.sqrt(sum / count);
}

function db(ratio: number): number {
  return 20 * Math.log10(ratio);
}

async function run(eq: Equalizer, input: Buffer, changeAt?: { sample: number; apply: () => void }): Promise<Buffer> {
  const stream = eq.createStream();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve) => stream.on("end", () => resolve()));
  if (changeAt) {
    const cut = changeAt.sample * 4;
    stream.write(input.subarray(0, cut));
    changeAt.apply();
    stream.end(input.subarray(cut));
  } else {
    stream.end(input);
  }
  await done;
  return Buffer.concat(chunks);
}

function tempEq(contents?: object): { eq: Equalizer; file: string } {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "geq-")), "eq.json");
  if (contents) writeFileSync(file, JSON.stringify(contents));
  return { eq: new Equalizer(file), file };
}

const flat = { bassDb: 0, trebleDb: 0, volume: 100 };

describe("10-band peaking filters", () => {
  it("uses the 10 ISO frequencies", () => {
    expect([...BAND_FREQUENCIES]).toEqual([31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
  });

  it("is exactly flat at 0 dB", () => {
    for (const f of BAND_FREQUENCIES) {
      const c = peaking(f, 0);
      expect(c).toEqual({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
      expect(biquadGainDb(c, f)).toBeCloseTo(0, 9);
    }
  });

  it("reaches the set gain at its centre frequency and leaves distant frequencies alone", () => {
    for (const f of [125, 1000, 4000]) {
      expect(biquadGainDb(peaking(f, 12), f)).toBeCloseTo(12, 1);
      expect(biquadGainDb(peaking(f, -9), f)).toBeCloseTo(-9, 1);
    }
    expect(Math.abs(biquadGainDb(peaking(1000, 12), 60))).toBeLessThan(1);
    expect(Math.abs(biquadGainDb(peaking(1000, 12), 12000))).toBeLessThan(1.5);
  });

  it("is about half the gain one octave-half away (Q = sqrt(2))", () => {
    const gain = biquadGainDb(peaking(1000, 12), 1000 * Math.SQRT2);
    expect(gain).toBeGreaterThan(4);
    expect(gain).toBeLessThan(9);
  });
});

describe("graphic EQ audio processing", () => {
  it("an old eq.json (bass, treble, volume only) loads defaults and sounds the same as before", async () => {
    const { eq } = tempEq({ bassDb: 10, trebleDb: -10, volume: 5 });
    expect(eq.snapshot()).toEqual({
      bassDb: 10,
      trebleDb: -10,
      volume: 5,
      eqEnabled: true,
      preampDb: 0,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      limiterEnabled: false,
    });
    const input = sine(1000, 1);
    const out = await run(eq, input);
    // With flat bands and 0 preamp the output equals input * volume through the tone shelves only.
    const reference = tempEq({ bassDb: 10, trebleDb: -10, volume: 5 }).eq;
    reference.update({ eqEnabled: false });
    const bypassed = await run(reference, input);
    expect(out.equals(bypassed)).toBe(true);
  });

  it("boosts and cuts the band's own frequency by about the set dB", async () => {
    const input = sine(1000, 1.5, 0.1);
    const base = await run(tempEq(flat).eq, input);
    const boosted = tempEq(flat).eq;
    boosted.update({ bands: [0, 0, 0, 0, 0, 12, 0, 0, 0, 0] });
    const cut = tempEq(flat).eq;
    cut.update({ bands: [0, 0, 0, 0, 0, -12, 0, 0, 0, 0] });
    expect(db(rms(await run(boosted, input), 0.5) / rms(base, 0.5))).toBeCloseTo(12, 0);
    expect(db(rms(await run(cut, input), 0.5) / rms(base, 0.5))).toBeCloseTo(-12, 0);
  });

  it("leaves other frequencies mostly unchanged", async () => {
    const input = sine(60, 1.5, 0.1);
    const base = await run(tempEq(flat).eq, input);
    const eq = tempEq(flat).eq;
    eq.update({ bands: [0, 0, 0, 0, 0, 12, 0, 0, 0, 0] });
    expect(Math.abs(db(rms(await run(eq, input), 0.5) / rms(base, 0.5)))).toBeLessThan(1);
  });

  it("eqEnabled false bypasses the bands and the preamp, but not bass/treble", async () => {
    const input = sine(1000, 1.5, 0.1);
    const plain = await run(tempEq(flat).eq, input);
    const eq = tempEq(flat).eq;
    eq.update({ bands: [0, 0, 0, 0, 0, 12, 0, 0, 0, 0], preampDb: 6, eqEnabled: false });
    expect((await run(eq, input)).equals(plain)).toBe(true);

    const tone = tempEq({ ...flat, bassDb: 10 }).eq;
    const toneOut = await run(tone, sine(60, 1.5, 0.1));
    tone.update({ eqEnabled: false });
    expect((await run(tone, sine(60, 1.5, 0.1))).equals(toneOut)).toBe(true);
  });

  it("applies the preamp as 10^(dB/20)", async () => {
    const input = sine(1000, 1.5, 0.1);
    const base = await run(tempEq(flat).eq, input);
    const eq = tempEq(flat).eq;
    eq.update({ preampDb: 6 });
    expect(db(rms(await run(eq, input), 0.5) / rms(base, 0.5))).toBeCloseTo(6, 0);
    eq.update({ preampDb: -6 });
    expect(db(rms(await run(eq, input), 0.5) / rms(base, 0.5))).toBeCloseTo(-6, 0);
  });

  it("volume still scales the output after the EQ", async () => {
    const input = sine(1000, 1.5, 0.1);
    const full = tempEq(flat).eq;
    full.update({ bands: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0] });
    const half = tempEq(flat).eq;
    half.update({ bands: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0], volume: 50 });
    expect(rms(await run(half, input), 0.5) / rms(await run(full, input), 0.5)).toBeCloseTo(0.5, 1);
  });

  it("changes bands on a running stream without a click", async () => {
    const eq = tempEq(flat).eq;
    const input = sine(1000, 2, 0.1);
    const out = await run(eq, input, {
      sample: RATE,
      apply: () => eq.update({ bands: [0, 0, 0, 0, 0, 15, 0, 0, 0, 0] }),
    });
    // No sample-to-sample jump bigger than the waveform's own slope allows (plus a margin).
    const maxSlope = 0.1 * 5.7 * (2 * Math.PI * 1000) / RATE * 32768 * 1.5;
    let worst = 0;
    for (let i = RATE - 2000; i < RATE + 6000; i += 1) {
      worst = Math.max(worst, Math.abs(out.readInt16LE(i * 4) - out.readInt16LE((i - 1) * 4)));
    }
    expect(worst).toBeLessThan(maxSlope);
    expect(db(rms(out, 1.5) / rms(out, 0.2, 0.9))).toBeCloseTo(15, 0);
  });

  it("toggles the EQ on a running stream without a click", async () => {
    const eq = tempEq(flat).eq;
    eq.update({ bands: [0, 0, 0, 0, 0, 15, 0, 0, 0, 0] });
    const input = sine(1000, 2, 0.1);
    const out = await run(eq, input, { sample: RATE, apply: () => eq.update({ eqEnabled: false }) });
    const maxSlope = 0.1 * 5.7 * (2 * Math.PI * 1000) / RATE * 32768 * 1.5;
    let worst = 0;
    for (let i = RATE - 2000; i < RATE + 6000; i += 1) {
      worst = Math.max(worst, Math.abs(out.readInt16LE(i * 4) - out.readInt16LE((i - 1) * 4)));
    }
    expect(worst).toBeLessThan(maxSlope);
  });
});

describe("limiter", () => {
  it("leaves quiet signals alone and never lets a sample pass the ceiling", () => {
    expect(limitSample(0.5)).toBe(0.5);
    expect(limitSample(-0.79)).toBe(-0.79);
    for (const x of [0.9, 1, 2, 10, -3]) expect(Math.abs(limitSample(x))).toBeLessThanOrEqual(0.98 + 1e-9);
    expect(limitSample(-2)).toBe(-limitSample(2));
  });

  it("is off by default (hard clip as before) and stops clipping when on", async () => {
    const input = sine(1000, 1.5, 0.3);
    const loud = tempEq(flat).eq;
    loud.update({ preampDb: 15, bands: [0, 0, 0, 0, 0, 15, 0, 0, 0, 0] });
    const clipped = await run(loud, input);
    let clippedSamples = 0;
    for (let o = RATE * 4 * 0.5; o + 1 < clipped.length; o += 2) if (Math.abs(clipped.readInt16LE(o)) >= 32700) clippedSamples += 1;
    expect(clippedSamples).toBeGreaterThan(0);

    loud.update({ limiterEnabled: true });
    const limited = await run(loud, input);
    let peak = 0;
    let atCeiling = 0;
    for (let o = RATE * 4 * 0.5; o + 1 < limited.length; o += 2) {
      const v = Math.abs(limited.readInt16LE(o));
      peak = Math.max(peak, v);
      if (v >= 32700) atCeiling += 1;
    }
    expect(atCeiling).toBe(0);
    expect(peak).toBeLessThanOrEqual(Math.ceil(0.98 * 32767) + 1);
  });

  it("does not change quiet audio when on", async () => {
    const input = sine(1000, 1, 0.2);
    const off = await run(tempEq(flat).eq, input);
    const on = tempEq(flat).eq;
    on.update({ limiterEnabled: true });
    expect((await run(on, input)).equals(off)).toBe(true);
  });
});

describe("eq.json persistence", () => {
  it("saves every field and reloads it", () => {
    const { eq, file } = tempEq({ bassDb: 10, trebleDb: -10, volume: 5 });
    eq.update({ bands: [1, 2, 3, 4, 5, -1, -2, -3, -4, -5], preampDb: -3.26, limiterEnabled: true, eqEnabled: false });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved).toEqual({
      bassDb: 10,
      trebleDb: -10,
      volume: 5,
      eqEnabled: false,
      preampDb: -3.3,
      bands: [1, 2, 3, 4, 5, -1, -2, -3, -4, -5],
      limiterEnabled: true,
    });
    expect(new Equalizer(file).snapshot()).toEqual(saved);
  });

  it("does not rewrite the file just by loading it", () => {
    const { file } = tempEq({ bassDb: 10, trebleDb: -10, volume: 5 });
    const before = readFileSync(file, "utf8");
    new Equalizer(file).snapshot();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("clamps and repairs bad saved values", () => {
    const { eq } = tempEq({ bassDb: 0, trebleDb: 0, volume: 50, preampDb: 40, bands: [99, -99, "x"], limiterEnabled: "yes", eqEnabled: "no" });
    const s = eq.snapshot();
    expect(s.preampDb).toBe(15);
    expect(s.bands).toEqual([15, -15, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.limiterEnabled).toBe(false);
    expect(s.eqEnabled).toBe(true);
  });

  it("clamps band updates to -15..15 and returns a copy", () => {
    const { eq } = tempEq(flat);
    const s = eq.update({ bands: [20, 20, 20, 20, 20, -20, -20, -20, -20, -20] });
    expect(s.bands).toEqual([15, 15, 15, 15, 15, -15, -15, -15, -15, -15]);
    s.bands[0] = 0;
    expect(eq.snapshot().bands[0]).toBe(15);
  });
});
