import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArtworkLookup, createWebApi, type WebApiServer } from "../src/web/webApi.js";
import { Equalizer } from "../src/audio/equalizer.js";
import { INITIAL_SOLOIST_STATE } from "../src/soloist/protocol.js";

const TOKEN = "test-token-0123456789abcdef";
const FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const ZEROS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const noArtFetch = (async () => ({ ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch;

const servers: WebApiServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function start(saved: object = { bassDb: 10, trebleDb: -10, volume: 5 }) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "webapi-eq-")), "eq.json");
  writeFileSync(file, JSON.stringify(saved));
  const eq = new Equalizer(file);
  const api = createWebApi(
    {
      soloist: { isConnected: () => true, state: { ...INITIAL_SOLOIST_STATE }, send: async () => ({}) },
      equalizer: eq,
      voicePresence: () => null,
      voiceMediaOpen: () => false,
      artwork: new ArtworkLookup(noArtFetch),
      startedAtMs: Date.now(),
    },
    TOKEN,
  );
  servers.push(api);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", () => resolve()));
  const address = api.server.address();
  const base = "http://127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
  const call = (method: string, url: string, body?: unknown, token: string | null = TOKEN) =>
    fetch(base + url, {
      method,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { file, eq, api, base, call };
}

describe("graphic EQ in /api/audio", () => {
  it("reports the new fields with defaults for an old eq.json, without rewriting it", async () => {
    const h = await start();
    const before = readFileSync(h.file, "utf8");
    const audio = (await (await h.call("GET", "/api/audio")).json()) as any;
    expect(audio).toMatchObject({
      volume: 5,
      bassDb: 10,
      trebleDb: -10,
      eqEnabled: true,
      preampDb: 0,
      bands: ZEROS,
      bandFrequencies: FREQS,
      limiterEnabled: false,
    });
    expect(audio.ranges.bands).toEqual({ min: -15, max: 15, step: 0.1, unit: "dB", count: 10 });
    expect(audio.ranges.preampDb).toEqual({ min: -15, max: 15, step: 0.1, unit: "dB" });
    expect(audio.ranges.volume).toEqual({ min: 0, max: 100, step: 1, unit: "%" });
    const state = (await (await h.call("GET", "/api/state")).json()) as any;
    expect(state.audio).toEqual(audio);
    expect(readFileSync(h.file, "utf8")).toBe(before);
  });

  it("sets all bands from an array and persists everything", async () => {
    const h = await start();
    const bands = [1, 2, 3.26, 4, 5, -1, -2, -3, -4, -5];
    const res = await h.call("PATCH", "/api/audio", { bands });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.audio.bands).toEqual([1, 2, 3.3, 4, 5, -1, -2, -3, -4, -5]);
    expect(body.audio).toMatchObject({ volume: 5, bassDb: 10, trebleDb: -10 });
    expect(JSON.parse(readFileSync(h.file, "utf8"))).toMatchObject({ bands: body.audio.bands, volume: 5, bassDb: 10, trebleDb: -10 });
  });

  it("sets single bands from an object keyed by frequency and keeps the others", async () => {
    const h = await start();
    await h.call("PUT", "/api/audio", { bands: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] });
    const res = await h.call("PATCH", "/api/audio", { bands: { "62": -6, "16000": 4 } });
    expect(((await res.json()) as any).audio.bands).toEqual([1, -6, 1, 1, 1, 1, 1, 1, 1, 4]);
  });

  it("clamps bands and preamp to -15..15", async () => {
    const h = await start();
    const res = await h.call("PUT", "/api/audio", { bands: [40, -40, 15, -15, 0, 0, 0, 0, 0, 0], preampDb: 99 });
    const audio = ((await res.json()) as any).audio;
    expect(audio.bands).toEqual([15, -15, 15, -15, 0, 0, 0, 0, 0, 0]);
    expect(audio.preampDb).toBe(15);
    await h.call("PUT", "/api/audio", { preampDb: -99 });
    expect(h.eq.snapshot().preampDb).toBe(-15);
    await h.call("PUT", "/api/audio", { preampDb: 2.26 });
    expect(h.eq.snapshot().preampDb).toBe(2.3);
  });

  it("sets eqEnabled and limiterEnabled", async () => {
    const h = await start();
    await h.call("POST", "/api/audio", { eqEnabled: false, limiterEnabled: true });
    expect(h.eq.snapshot()).toMatchObject({ eqEnabled: false, limiterEnabled: true });
    expect(JSON.parse(readFileSync(h.file, "utf8"))).toMatchObject({ eqEnabled: false, limiterEnabled: true });
  });

  it.each([
    [{ bands: [0, 0, 0] }],
    [{ bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }],
    [{ bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, "5"] }],
    [{ bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, null] }],
    [{ bands: { "100": 3 } }],
    [{ bands: { "1000": "loud" } }],
    [{ bands: 5 }],
    [{ eqEnabled: "on" }],
    [{ limiterEnabled: 1 }],
    [{ preampDb: "3" }],
    [{ eqPreset: "rock" }],
  ])("rejects invalid body %j and changes nothing", async (body) => {
    const h = await start();
    const before = h.eq.snapshot();
    const fileBefore = readFileSync(h.file, "utf8");
    const res = await h.call("PUT", "/api/audio", body);
    expect(res.status).toBe(400);
    expect(h.eq.snapshot()).toEqual(before);
    expect(readFileSync(h.file, "utf8")).toBe(fileBefore);
  });

  it("does not apply a valid field when another field in the same request is invalid", async () => {
    const h = await start();
    const res = await h.call("PUT", "/api/audio", { volume: 80, bands: [1, 2] });
    expect(res.status).toBe(400);
    expect(h.eq.snapshot().volume).toBe(5);
  });

  it("requires the token for EQ changes", async () => {
    const h = await start();
    expect((await h.call("PUT", "/api/audio", { bands: ZEROS }, null)).status).toBe(401);
    expect((await h.call("PUT", "/api/audio", { preampDb: 5 }, "nope")).status).toBe(401);
    expect(h.eq.snapshot().preampDb).toBe(0);
  });

  it("keeps the old volume/bass/treble behaviour", async () => {
    const h = await start();
    await h.call("PUT", "/api/audio", { volume: 42.4, bassDb: -3, trebleDb: 2 });
    expect(h.eq.snapshot()).toMatchObject({ volume: 42, bassDb: -3, trebleDb: 2, bands: ZEROS });
  });

  it("pushes an SSE state event after an EQ change", async () => {
    const h = await start();
    const controller = new AbortController();
    const res = await fetch(h.base + "/api/events", { headers: { Authorization: "Bearer " + TOKEN }, signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    while (!text.includes('"bands"')) text += decoder.decode((await reader.read()).value);
    await h.call("PATCH", "/api/audio", { preampDb: -4 });
    let next = "";
    while (!next.includes('"preampDb":-4')) next += decoder.decode((await reader.read()).value);
    expect(next).toContain("event: state");
    controller.abort();
  });
});
