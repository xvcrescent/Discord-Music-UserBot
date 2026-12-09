import { describe, expect, it } from "vitest";
import { Equalizer, formatEqualizer } from "../src/audio/equalizer.js";
import { parseDmCommand } from "../src/decision/commands.js";

function sine(frequency: number, seconds: number, amplitude = 0.2): Buffer {
  const samples = Math.floor(48000 * seconds);
  const buf = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * i) / 48000) * amplitude * 32767);
    buf.writeInt16LE(value, i * 4);
    buf.writeInt16LE(value, i * 4 + 2);
  }
  return buf;
}

function rms(buf: Buffer, skipSeconds = 0.2): number {
  const start = Math.floor(48000 * skipSeconds) * 4;
  let sum = 0;
  let count = 0;
  for (let offset = start; offset + 1 < buf.length; offset += 2) {
    const sample = buf.readInt16LE(offset) / 32768;
    sum += sample * sample;
    count += 1;
  }
  return Math.sqrt(sum / count);
}

async function filter(eq: Equalizer, input: Buffer): Promise<Buffer> {
  const stream = eq.createStream();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  stream.end(input);
  await done;
  return Buffer.concat(chunks);
}

describe("equalizer commands", () => {
  it("reads bass, treble, volume, and eq without treating song titles as controls", () => {
    expect(parseDmCommand("eq")).toEqual({ kind: "audio", band: "eq", adjustment: { mode: "show" } });
    expect(parseDmCommand("bass +3")).toEqual({
      kind: "audio",
      band: "bass",
      adjustment: { mode: "delta", value: 3 },
    });
    expect(parseDmCommand("treble -2")).toEqual({
      kind: "audio",
      band: "treble",
      adjustment: { mode: "delta", value: -2 },
    });
    expect(parseDmCommand("volume down")).toEqual({
      kind: "audio",
      band: "volume",
      adjustment: { mode: "delta", value: -10 },
    });
    expect(parseDmCommand("volume 70")).toEqual({
      kind: "audio",
      band: "volume",
      adjustment: { mode: "set", value: 70 },
    });
    expect(parseDmCommand("bass guitar")).toEqual({
      kind: "request",
      query: "bass guitar",
      explicitPlay: false,
    });
  });
});

describe("equalizer audio", () => {
  it("leaves audio unchanged at flat settings and boosts bass on a low tone", async () => {
    const flat = new Equalizer(null);
    const input = sine(80, 1);
    const unchanged = await filter(flat, input);
    expect(rms(unchanged)).toBeGreaterThan(rms(input) * 0.95);
    expect(rms(unchanged)).toBeLessThan(rms(input) * 1.05);

    const boosted = new Equalizer(null);
    boosted.setBass(8);
    const loud = await filter(boosted, input);
    expect(rms(loud)).toBeGreaterThan(rms(input) * 1.4);

    const cut = new Equalizer(null);
    cut.setBass(-8);
    const quiet = await filter(cut, input);
    expect(rms(quiet)).toBeLessThan(rms(input) * 0.75);
  });

  it("boosts treble on a high tone and lowers volume", async () => {
    const input = sine(8000, 1);
    const boosted = new Equalizer(null);
    boosted.setTreble(8);
    const loud = await filter(boosted, input);
    expect(rms(loud)).toBeGreaterThan(rms(input) * 1.4);

    const quietVol = new Equalizer(null);
    quietVol.setVolume(50);
    const half = await filter(quietVol, input);
    expect(rms(half)).toBeGreaterThan(rms(input) * 0.45);
    expect(rms(half)).toBeLessThan(rms(input) * 0.55);
  });

  it("draws a text slider for the current levels", () => {
    const eq = new Equalizer(null);
    eq.setBass(4);
    const text = formatEqualizer(eq.snapshot());
    expect(text).toContain("Bass");
    expect(text).toContain("+4 dB");
    expect(text).toContain("●");
  });
});
