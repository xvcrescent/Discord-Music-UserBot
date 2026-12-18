import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ArtworkLookup,
  createWebApi,
  loadWebApiToken,
  resolveWebApiPort,
  startWebApi,
  type WebApiDeps,
  type WebApiServer,
} from "../src/web/webApi.js";
import { Equalizer } from "../src/audio/equalizer.js";
import { INITIAL_SOLOIST_STATE, type SoloistCommand, type SoloistState } from "../src/soloist/protocol.js";

const TOKEN = "test-token-0123456789abcdef";

const sampleState: SoloistState = {
  ...INITIAL_SOLOIST_STATE,
  loggedIn: true,
  isActive: true,
  deviceName: "Discord Music Bot",
  status: "playing",
  item: { uri: "spotify:track:abc123", entityType: "track", name: "Song", creators: ["Artist A", "Artist B"], durationMs: 121_000 },
  context: { uri: "spotify:album:al1", entityType: "album", name: "The Album", creators: [], durationMs: null },
  shuffle: false,
  repeat: "off",
  positionMs: 109_000,
  timestampMs: 1_000_000,
  speed: 1,
  upcoming: [
    { uid: "u1", source: "queue", item: { uri: "spotify:track:next1", entityType: "track", name: "Next", creators: ["Other"], durationMs: 200_000 } },
  ],
};

const noArtFetch = (async () => ({ ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch;

const queueAsks = { count: 0 };

interface Harness {
  base: string;
  api: WebApiServer;
  sent: SoloistCommand[];
  eq: Equalizer;
  eqFile: string;
  state: SoloistState;
  connected: boolean;
}

const open: Harness[] = [];

async function harness(options: { eq?: { bassDb: number; trebleDb: number; volume: number }; state?: Partial<SoloistState>; failWith?: string } = {}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), "webapi-"));
  const eqFile = path.join(dir, "eq.json");
  writeFileSync(eqFile, JSON.stringify(options.eq ?? { bassDb: 10, trebleDb: -10, volume: 5 }));
  const eq = new Equalizer(eqFile);
  const sent: SoloistCommand[] = [];
  const state: SoloistState = { ...sampleState, ...(options.state ?? {}) };
  const h = { sent, eq, eqFile, state, connected: true } as Harness;
  const deps: WebApiDeps = {
    soloist: {
      isConnected: () => h.connected,
      get state() {
        return h.state;
      },
      send: async (command) => {
        if (command.command === "get_queue") {
          queueAsks.count += 1;
          return { type: "queue_changed", upcoming: h.state.upcoming };
        }
        if (options.failWith) throw new Error(options.failWith);
        sent.push(command);
        return {};
      },
    },
    equalizer: eq,
    voicePresence: () => ({ guildId: "g1", guildName: "Server", channelId: "c1", channelName: "General" }),
    voiceMediaOpen: () => true,
    artwork: new ArtworkLookup(noArtFetch),
    startedAtMs: Date.now() - 5000,
    now: () => 1_000_000 + 4_000,
  };
  const api = createWebApi(deps, TOKEN);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", () => resolve()));
  const address = api.server.address();
  h.base = "http://127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
  h.api = api;
  open.push(h);
  return h;
}

afterEach(async () => {
  while (open.length) await open.pop()!.api.close();
});

function call(h: Harness, method: string, url: string, body?: unknown, token: string | null = TOKEN, contentType = "application/json") {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = contentType;
  return fetch(h.base + url, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
}

describe("web API configuration", () => {
  it("defaults the port, accepts a custom one, and can be turned off", () => {
    expect(resolveWebApiPort({})).toBe(3870);
    expect(resolveWebApiPort({ WEB_API_PORT: "3900" })).toBe(3900);
    expect(resolveWebApiPort({ WEB_API_PORT: "off" })).toBeNull();
    expect(resolveWebApiPort({ WEB_API_PORT: "0" })).toBeNull();
    expect(resolveWebApiPort({ WEB_API_PORT: "nope" })).toBe(3870);
  });

  it("reads the token from the env first, then the token file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "webtok-"));
    const file = path.join(dir, ".web-api-token");
    expect(loadWebApiToken({}, file)).toBeNull();
    writeFileSync(file, "file-token-0123456789\n");
    expect(loadWebApiToken({}, file)).toBe("file-token-0123456789");
    expect(loadWebApiToken({ WEB_API_TOKEN: "env-token-0123456789" }, file)).toBe("env-token-0123456789");
  });

  it("does not start without a token or with a short token", () => {
    const logs: string[] = [];
    const deps = { log: (line: string) => logs.push(line) } as unknown as WebApiDeps;
    expect(startWebApi({ deps, env: {}, tokenFile: "/nonexistent/.web-api-token" })).toBeNull();
    expect(startWebApi({ deps, env: { WEB_API_TOKEN: "short" }, tokenFile: "/nonexistent" })).toBeNull();
    expect(logs.join("\n")).not.toContain("WEB_API_TOKEN=short");
  });
});

describe("web API auth", () => {
  it("health is public and reports the service", async () => {
    const h = await harness();
    const res = await call(h, "GET", "/api/health", undefined, null);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: "discord-music-bot", soloistConnected: true });
  });

  it.each(["/api/state", "/api/now-playing", "/api/queue", "/api/audio", "/api/events"])("requires the bearer token on %s", async (url) => {
    const h = await harness();
    const missing = await call(h, "GET", url, undefined, null);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toMatch(/Bearer/);
    expect((await call(h, "GET", url, undefined, "wrong-token-000000000000")).status).toBe(401);
    expect((await call(h, "GET", url, undefined, TOKEN + "x")).status).toBe(401);
  });

  it("rejects mutating calls without the token and changes nothing", async () => {
    const h = await harness();
    expect((await call(h, "POST", "/api/playback/next", {}, null)).status).toBe(401);
    expect((await call(h, "PUT", "/api/audio", { volume: 50 }, "bad")).status).toBe(401);
    expect(h.sent).toEqual([]);
    expect(h.eq.snapshot().volume).toBe(5);
  });

  it("accepts a case-insensitive Bearer scheme", async () => {
    const h = await harness();
    const res = await fetch(h.base + "/api/state", { headers: { Authorization: "bearer " + TOKEN } });
    expect(res.status).toBe(200);
  });
});

describe("web API state", () => {
  it("returns the playing track, progress, queue, audio and voice", async () => {
    const h = await harness();
    const res = await call(h, "GET", "/api/state");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    const body = (await res.json()) as any;
    expect(body.track).toMatchObject({
      uri: "spotify:track:abc123",
      url: "https://open.spotify.com/track/abc123",
      title: "Song",
      artists: ["Artist A", "Artist B"],
      album: "The Album",
      albumUri: "spotify:album:al1",
      durationMs: 121_000,
      artworkUrl: null,
    });
    expect(body.playback).toMatchObject({ status: "playing", isPlaying: true, isPaused: false, shuffle: false, repeat: "off" });
    // 109 s anchored at t, now is t + 4 s, playing at speed 1
    expect(body.progress).toMatchObject({ positionMs: 113_000, durationMs: 121_000, updatedAtMs: 1_004_000, isPlaying: true });
    expect(body.queue).toHaveLength(1);
    expect(body.queue[0]).toMatchObject({ uid: "u1", title: "Next", artists: ["Other"], uri: "spotify:track:next1" });
    expect(body.audio).toMatchObject({ volume: 5, bassDb: 10, trebleDb: -10 });
    expect(body.audio.ranges.volume).toEqual({ min: 0, max: 100, step: 1, unit: "%" });
    expect(body.audio.ranges.bassDb).toEqual({ min: -10, max: 10, step: 0.1, unit: "dB" });
    expect(body.voice).toMatchObject({ connected: true, mediaOpen: true, channelName: "General", guildName: "Server" });
    expect(body.capabilities).toMatchObject({ seek: true, shuffle: true, repeat: ["off", "context", "track"] });
  });

  it("does not advance the position while paused, and clamps to the duration", async () => {
    const paused = await harness({ state: { status: "paused" } });
    expect(((await (await call(paused, "GET", "/api/state")).json()) as any).progress).toMatchObject({ positionMs: 109_000, isPlaying: false });
    const end = await harness({ state: { positionMs: 120_000 } });
    expect(((await (await call(end, "GET", "/api/state")).json()) as any).progress.positionMs).toBe(121_000);
  });

  it("handles nothing playing", async () => {
    const h = await harness({ state: { item: null, context: null, status: "idle", upcoming: [] } });
    const body = (await (await call(h, "GET", "/api/now-playing")).json()) as any;
    expect(body.track).toBeNull();
    expect(body.context).toBeNull();
    expect(body.progress.durationMs).toBeNull();
    expect(body.queue).toEqual([]);
  });

  it("serves the queue on its own", async () => {
    const h = await harness();
    const body = (await (await call(h, "GET", "/api/queue")).json()) as any;
    expect(body.track.title).toBe("Song");
    expect(body.queue[0].title).toBe("Next");
  });

  it("fills artwork from Spotify oEmbed and caches it", async () => {
    let calls = 0;
    const fake = (async (url: string) => {
      calls += 1;
      expect(url).toContain("oembed");
      return { ok: true, status: 200, json: async () => ({ thumbnail_url: "https://image-cdn.example/art", thumbnail_width: 300, thumbnail_height: 300 }) };
    }) as unknown as typeof fetch;
    const art = new ArtworkLookup(fake);
    expect(art.get("spotify:track:abc123")).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(art.get("spotify:track:abc123")).toEqual({ url: "https://image-cdn.example/art", width: 300, height: 300 });
    art.get("spotify:track:abc123");
    expect(calls).toBe(1);
    art.get("spotify:local:xyz"); await new Promise((r) => setTimeout(r, 5)); expect(art.get("spotify:local:xyz")).toBeNull();
  });
});

describe("web API audio controls", () => {
  it("reads current values without writing the file", async () => {
    const h = await harness();
    const before = readFileSync(h.eqFile, "utf8");
    const body = (await (await call(h, "GET", "/api/audio")).json()) as any;
    expect(body).toMatchObject({ volume: 5, bassDb: 10, trebleDb: -10 });
    expect(readFileSync(h.eqFile, "utf8")).toBe(before);
  });

  it("updates volume, bass and treble and saves them like the DM commands do", async () => {
    const h = await harness();
    const res = await call(h, "PUT", "/api/audio", { volume: 42, bassDb: 3.26, trebleDb: -4 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).audio).toMatchObject({ volume: 42, bassDb: 3.3, trebleDb: -4 });
    expect(JSON.parse(readFileSync(h.eqFile, "utf8"))).toMatchObject({ bassDb: 3.3, trebleDb: -4, volume: 42 });
  });

  it("changes only the fields sent (PATCH and POST too)", async () => {
    const h = await harness();
    await call(h, "PATCH", "/api/audio", { volume: 7 });
    expect(h.eq.snapshot()).toMatchObject({ bassDb: 10, trebleDb: -10, volume: 7 });
    await call(h, "POST", "/api/audio", { trebleDb: 0 });
    expect(h.eq.snapshot()).toMatchObject({ bassDb: 10, trebleDb: 0, volume: 7 });
  });

  it("clamps out-of-range values and rounds volume to whole percent", async () => {
    const h = await harness();
    await call(h, "PUT", "/api/audio", { volume: 250, bassDb: 99, trebleDb: -99 });
    expect(h.eq.snapshot()).toMatchObject({ bassDb: 10, trebleDb: -10, volume: 100 });
    await call(h, "PUT", "/api/audio", { volume: -5.4 });
    expect(h.eq.snapshot().volume).toBe(0);
    await call(h, "PUT", "/api/audio", { volume: 33.6 });
    expect(h.eq.snapshot().volume).toBe(34);
  });

  it.each([
    [{ volume: "50" }],
    [{ bassDb: null }],
    [{ trebleDb: "loud" }],
    [{}],
    [{ loudness: 3 }],
    [[1, 2]],
  ])("rejects invalid audio body %j and changes nothing", async (body) => {
    const h = await harness();
    const res = await call(h, "PUT", "/api/audio", body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).ok).toBe(false);
    expect(h.eq.snapshot()).toMatchObject({ bassDb: 10, trebleDb: -10, volume: 5 });
  });

  it("rejects malformed JSON and non-JSON content types", async () => {
    const h = await harness();
    expect((await call(h, "PUT", "/api/audio", "{nope")).status).toBe(400);
    expect((await call(h, "PUT", "/api/audio", "volume=3", TOKEN, "text/plain")).status).toBe(415);
    expect(h.eq.snapshot().volume).toBe(5);
  });

  it("rejects an oversized body", async () => {
    const h = await harness();
    const res = await call(h, "PUT", "/api/audio", { volume: 1, pad: "x".repeat(20_000) });
    expect(res.status).toBe(413);
  });
});

describe("web API playback controls", () => {
  it.each([
    ["play", [{ command: "play" }]],
    ["pause", [{ command: "pause" }]],
    ["next", [{ command: "skip_next" }]],
    ["previous", [{ command: "skip_prev" }]],
  ])("POST /api/playback/%s sends the Soloist command", async (action, expected) => {
    const h = await harness();
    const res = await call(h, "POST", "/api/playback/" + action, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ ok: true, action });
    expect(body.state.track.title).toBe("Song");
    expect(h.sent).toEqual(expected);
  });

  it("toggles between pause and play", async () => {
    const playing = await harness();
    await call(playing, "POST", "/api/playback/toggle", {});
    expect(playing.sent).toEqual([{ command: "pause" }]);
    const paused = await harness({ state: { status: "paused" } });
    await call(paused, "POST", "/api/playback/toggle", {});
    expect(paused.sent).toEqual([{ command: "play" }]);
  });

  it("works with no body at all", async () => {
    const h = await harness();
    expect((await call(h, "POST", "/api/playback/next")).status).toBe(200);
  });

  it("seeks and clamps to the track", async () => {
    const h = await harness();
    await call(h, "POST", "/api/playback/seek", { positionMs: 45_000.4 });
    await call(h, "POST", "/api/playback/seek", { positionMs: -10 });
    await call(h, "POST", "/api/playback/seek", { positionMs: 999_999 });
    expect(h.sent).toEqual([
      { command: "seek", position_ms: 45_000 },
      { command: "seek", position_ms: 0 },
      { command: "seek", position_ms: 121_000 },
    ]);
    expect((await call(h, "POST", "/api/playback/seek", {})).status).toBe(400);
    expect((await call(h, "POST", "/api/playback/seek", { positionMs: "10" })).status).toBe(400);
  });

  it("sets or toggles shuffle", async () => {
    const h = await harness();
    await call(h, "POST", "/api/playback/shuffle", { enabled: true });
    await call(h, "POST", "/api/playback/shuffle", {});
    expect(h.sent).toEqual([
      { command: "set_shuffle", enabled: true },
      { command: "set_shuffle", enabled: true },
    ]);
    expect((await call(h, "POST", "/api/playback/shuffle", { enabled: "yes" })).status).toBe(400);
  });

  it("sets repeat modes and cycles when no mode is given", async () => {
    const h = await harness();
    await call(h, "POST", "/api/playback/repeat", { mode: "track" });
    expect(h.sent).toEqual([
      { command: "set_repeat_context", enabled: false },
      { command: "set_repeat_track", enabled: true },
    ]);
    h.sent.length = 0;
    await call(h, "POST", "/api/playback/repeat", {});
    expect(h.sent).toEqual([
      { command: "set_repeat_track", enabled: false },
      { command: "set_repeat_context", enabled: true },
    ]);
    h.sent.length = 0;
    h.state = { ...h.state, repeat: "track" };
    await call(h, "POST", "/api/playback/repeat", {});
    expect(h.sent).toEqual([
      { command: "set_repeat_track", enabled: false },
      { command: "set_repeat_context", enabled: false },
    ]);
    expect((await call(h, "POST", "/api/playback/repeat", { mode: "all" })).status).toBe(400);
  });

  it("reports unknown actions, wrong methods and unknown paths", async () => {
    const h = await harness();
    expect((await call(h, "POST", "/api/playback/explode", {})).status).toBe(404);
    const wrong = await call(h, "GET", "/api/playback/next");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
    expect((await call(h, "DELETE", "/api/audio")).status).toBe(405);
    expect((await call(h, "GET", "/api/nope")).status).toBe(404);
    expect((await call(h, "GET", "/", undefined, null)).status).toBe(404);
  });

  it("answers 503 when Soloist is down or not paired, and 502/429 on command errors", async () => {
    const down = await harness();
    down.connected = false;
    expect((await call(down, "POST", "/api/playback/next", {})).status).toBe(503);
    const unpaired = await harness({ state: { loggedIn: false } });
    expect((await call(unpaired, "POST", "/api/playback/next", {})).status).toBe(503);
    const failing = await harness({ failWith: "socket closed" });
    expect((await call(failing, "POST", "/api/playback/next", {})).status).toBe(502);
    const limited = await harness({ failWith: "HTTP 429 rate limited" });
    expect((await call(limited, "POST", "/api/playback/next", {})).status).toBe(429);
  });
});

describe("web API queue refresh", () => {
  it("asks Soloist for the queue on state reads, at most once every 3 seconds", async () => {
    const h = await harness();
    queueAsks.count = 0;
    expect((await call(h, "GET", "/api/state")).status).toBe(200);
    await call(h, "GET", "/api/queue");
    await call(h, "GET", "/api/now-playing");
    expect(queueAsks.count).toBe(1);
    expect(h.sent).toEqual([]);
  });
});

describe("web API events (SSE)", () => {
  it("streams the state and pushes changes", async () => {
    const h = await harness();
    const controller = new AbortController();
    const res = await fetch(h.base + "/api/events", { headers: { Authorization: "Bearer " + TOKEN }, signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    while (!text.includes("event: state")) text += decoder.decode((await reader.read()).value);
    expect(text).toContain('"title":"Song"');
    h.state = { ...h.state, status: "paused" };
    h.api.notify();
    let next = "";
    while (!next.includes("event: state")) next += decoder.decode((await reader.read()).value);
    expect(next).toContain('"status":"paused"');
    controller.abort();
  });
});

describe("web API binding", () => {
  it("listens on 127.0.0.1 only", async () => {
    const h = await harness();
    const address = h.api.server.address();
    expect(typeof address === "object" && address?.address).toBe("127.0.0.1");
  });

  it("starts from the token file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "webstart-"));
    const file = path.join(dir, ".web-api-token");
    writeFileSync(file, TOKEN);
    const base = await harness();
    await base.api.close();
    open.pop();
    const logs: string[] = [];
    const api = startWebApi({
      env: { WEB_API_PORT: "0x" },
      tokenFile: file,
      deps: {
        soloist: { isConnected: () => true, state: sampleState, send: async () => ({}) },
        equalizer: base.eq,
        voicePresence: () => null,
        voiceMediaOpen: () => false,
        artwork: new ArtworkLookup(noArtFetch),
        startedAtMs: Date.now(),
        log: (line) => logs.push(line),
      },
    });
    expect(api).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logs.join("\n")).toContain("127.0.0.1:3870");
    expect(logs.join("\n")).not.toContain(TOKEN);
    await api!.close();
    expect(existsSync(file)).toBe(true);
  });
});
