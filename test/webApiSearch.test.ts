import { afterEach, describe, expect, it } from "vitest";
import { ArtworkLookup, createWebApi, normalizeTrackUri, type WebApiServer } from "../src/web/webApi.js";
import { Equalizer } from "../src/audio/equalizer.js";
import { SpotifyMetadata } from "../src/spotify/client.js";
import { INITIAL_SOLOIST_STATE, type SoloistCommand, type SoloistState } from "../src/soloist/protocol.js";

const TOKEN = "test-token-0123456789abcdef";
const ID = "4uLU6hMCjMI75M1A2tKUQC";
const noArtFetch = (async () => ({ ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch;

const servers: WebApiServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

const track = (n: number) => ({
  id: String(n).padStart(22, "a"),
  uri: "spotify:track:" + String(n).padStart(22, "a"),
  url: "https://open.spotify.com/track/x",
  title: "Song " + n,
  artists: ["Artist"],
  album: "Album",
  albumUri: "spotify:album:al",
  durationMs: 1000,
  artworkUrl: null,
  artwork: null,
  explicit: false,
});

interface Options {
  search?: ((q: string, limit: number) => Promise<any[]>) | null;
  state?: Partial<SoloistState>;
  addFails?: string;
  connected?: boolean;
}

async function start(options: Options = {}) {
  const sent: SoloistCommand[] = [];
  const state: SoloistState = {
    ...INITIAL_SOLOIST_STATE,
    loggedIn: true,
    isActive: true,
    status: "playing",
    item: { uri: "spotify:track:" + ID, entityType: "track", name: "Now", creators: [], durationMs: 1000 },
    ...(options.state ?? {}),
  };
  const upcoming: SoloistState["upcoming"] = [];
  const h = { state, upcoming };
  const calls: Array<{ q: string; limit: number }> = [];
  const api = createWebApi(
    {
      soloist: {
        isConnected: () => options.connected ?? true,
        get state() {
          return { ...h.state, upcoming: h.upcoming };
        },
        send: async (command) => {
          sent.push(command);
          if (command.command === "add_to_queue") {
            if (options.addFails) throw new Error(options.addFails);
            h.upcoming.push({ uid: "u" + h.upcoming.length, source: "queue", item: { uri: command.uri, entityType: "track", name: "Added", creators: ["A"], durationMs: 1000 } });
            return {};
          }
          if (command.command === "get_queue") return { type: "queue_changed", upcoming: h.upcoming };
          return {};
        },
      },
      equalizer: new Equalizer(null),
      voicePresence: () => null,
      voiceMediaOpen: () => false,
      artwork: new ArtworkLookup(noArtFetch),
      search:
        options.search === null
          ? null
          : {
              searchTracks: async (q, limit) => {
                calls.push({ q, limit });
                if (options.search) return options.search(q, limit);
                return Array.from({ length: limit }, (_, i) => track(i));
              },
            },
      startedAtMs: Date.now(),
    },
    TOKEN,
  );
  servers.push(api);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", () => resolve()));
  const address = api.server.address();
  const base = "http://127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
  const call = (method: string, url: string, body?: unknown, token: string | null = TOKEN, contentType = "application/json") =>
    fetch(base + url, {
      method,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Type": contentType } : {}),
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  return { api, base, call, sent, calls, h };
}

describe("normalizeTrackUri", () => {
  it.each([
    ["spotify:track:" + ID, "spotify:track:" + ID],
    ["  spotify:track:" + ID + " ", "spotify:track:" + ID],
    ["https://open.spotify.com/track/" + ID, "spotify:track:" + ID],
    ["https://open.spotify.com/track/" + ID + "?si=abc123", "spotify:track:" + ID],
    ["https://open.spotify.com/intl-de/track/" + ID, "spotify:track:" + ID],
    ["http://spotify.com/track/" + ID, "spotify:track:" + ID],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeTrackUri(input)).toBe(expected);
  });

  it.each([
    "",
    "hello",
    "spotify:album:" + ID,
    "spotify:track:short",
    "https://open.spotify.com/album/" + ID,
    "https://example.com/track/" + ID,
    "https://open.spotify.com/track/" + ID + "x",
  ])("rejects %j", (input) => {
    expect(normalizeTrackUri(input)).toBeNull();
  });
});

describe("GET /api/search", () => {
  it("requires the token", async () => {
    const h = await start();
    expect((await h.call("GET", "/api/search?q=daft", undefined, null)).status).toBe(401);
    expect((await h.call("GET", "/api/search?q=daft", undefined, "wrong")).status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  it("returns results with the default limit of 10 and a trimmed query", async () => {
    const h = await start();
    const res = await h.call("GET", "/api/search?q=%20daft%20punk%20");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ ok: true, query: "daft punk", limit: 10 });
    expect(body.tracks).toHaveLength(10);
    expect(h.calls).toEqual([{ q: "daft punk", limit: 10 }]);
  });

  it("clamps limit to 1..20", async () => {
    const h = await start();
    expect(((await (await h.call("GET", "/api/search?q=x&limit=3")).json()) as any).limit).toBe(3);
    expect(((await (await h.call("GET", "/api/search?q=x&limit=500")).json()) as any).limit).toBe(20);
    expect(((await (await h.call("GET", "/api/search?q=x&limit=0")).json()) as any).limit).toBe(1);
    expect(h.calls.map((c) => c.limit)).toEqual([3, 20, 1]);
  });

  it.each(["", "?q=", "?q=%20%20", "?limit=3"])("rejects a missing or empty q (%s)", async (qs) => {
    const h = await start();
    const res = await h.call("GET", "/api/search" + qs);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("missing_query");
  });

  it("rejects a too long query and a non-integer limit", async () => {
    const h = await start();
    expect((await h.call("GET", "/api/search?q=" + "a".repeat(201))).status).toBe(400);
    for (const bad of ["abc", "1.5", "-2", "1e3"]) {
      const res = await h.call("GET", "/api/search?q=x&limit=" + bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("invalid_limit");
    }
    expect(h.calls).toEqual([]);
  });

  it("returns 503 when Spotify search is not configured", async () => {
    const h = await start({ search: null });
    const res = await h.call("GET", "/api/search?q=x");
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("search_not_configured");
  });

  it("maps Spotify rate limits to 429 and other failures to 502", async () => {
    const limited = await start({ search: async () => { throw Object.assign(new Error("Spotify request failed (429)"), { status: 429 }); } });
    const r1 = await limited.call("GET", "/api/search?q=x");
    expect(r1.status).toBe(429);
    expect(((await r1.json()) as any).error.code).toBe("rate_limited");
    const broken = await start({ search: async () => { throw Object.assign(new Error("Spotify request failed (500): secret detail"), { status: 500 }); } });
    const r2 = await broken.call("GET", "/api/search?q=x");
    expect(r2.status).toBe(502);
    const text = await r2.text();
    expect(text).not.toContain("secret detail");
    const network = await start({ search: async () => { throw new Error("fetch failed"); } });
    expect((await network.call("GET", "/api/search?q=x")).status).toBe(502);
  });

  it("rejects other methods", async () => {
    const h = await start();
    const res = await h.call("POST", "/api/search?q=x", {});
    expect(res.status).toBe(405);
  });
});

describe("SpotifyMetadata.searchTracks", () => {
  function fakeFetch(searchResponse: { status: number; body: unknown }, seen: string[]) {
    return (async (url: string, init?: RequestInit) => {
      seen.push(url);
      if (url.includes("accounts.spotify.com")) {
        return { ok: true, status: 200, json: async () => ({ access_token: "t", expires_in: 3600 }) };
      }
      return { ok: searchResponse.status === 200, status: searchResponse.status, json: async () => searchResponse.body };
    }) as unknown as typeof fetch;
  }

  const rawTrack = {
    type: "track",
    id: ID,
    uri: "spotify:track:" + ID,
    name: "Never Gonna Give You Up",
    explicit: true,
    duration_ms: 213573,
    artists: [{ name: "Rick Astley" }],
    album: {
      name: "Whenever You Need Somebody",
      uri: "spotify:album:al1",
      images: [
        { url: "https://img/640", width: 640, height: 640 },
        { url: "https://img/300", width: 300, height: 300 },
        { url: "https://img/64", width: 64, height: 64 },
      ],
    },
  };

  it("maps Spotify tracks to the API shape and honours the market", async () => {
    const seen: string[] = [];
    const client = new SpotifyMetadata({ clientId: "id", clientSecret: "s", market: "GB", fetchImpl: fakeFetch({ status: 200, body: { tracks: { items: [rawTrack, null, { type: "episode" }] } } }, seen) });
    const tracks = await client.searchTracks("rick astley", 5);
    expect(tracks).toEqual([
      {
        id: ID,
        uri: "spotify:track:" + ID,
        url: "https://open.spotify.com/track/" + ID,
        title: "Never Gonna Give You Up",
        artists: ["Rick Astley"],
        album: "Whenever You Need Somebody",
        albumUri: "spotify:album:al1",
        durationMs: 213573,
        artworkUrl: "https://img/300",
        artwork: { url: "https://img/300", width: 300, height: 300 },
        explicit: true,
      },
    ]);
    const search = seen.find((u) => u.includes("/v1/search"))!;
    expect(search).toContain("market=GB");
    expect(search).toContain("limit=5");
    expect(search).toContain("type=track");
    expect(search).toContain("q=rick+astley");
  });

  it("throws an error carrying the Spotify status", async () => {
    const client = new SpotifyMetadata({ clientId: "id", clientSecret: "s", fetchImpl: fakeFetch({ status: 429, body: {} }, []) });
    await expect(client.searchTracks("x", 5)).rejects.toMatchObject({ status: 429 });
  });

  it("handles tracks with no album art", async () => {
    const client = new SpotifyMetadata({ clientId: "id", clientSecret: "s", fetchImpl: fakeFetch({ status: 200, body: { tracks: { items: [{ ...rawTrack, album: { name: "A" }, explicit: false }] } } }, []) });
    const [t] = await client.searchTracks("x", 1);
    expect(t).toMatchObject({ artwork: null, artworkUrl: null, albumUri: null, explicit: false });
  });
});

describe("POST /api/queue/add", () => {
  it("requires the token", async () => {
    const h = await start();
    expect((await h.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID }, null)).status).toBe(401);
    expect(h.sent.filter((c) => c.command === "add_to_queue")).toEqual([]);
  });

  it("adds a track by URI, force-refreshes the queue and returns it", async () => {
    const h = await start();
    await h.call("GET", "/api/state"); // fills the 3 s queue cache
    const res = await h.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ ok: true, uri: "spotify:track:" + ID, queuedWhileIdle: false });
    expect(body.queue).toHaveLength(1);
    expect(body.queue[0].uri).toBe("spotify:track:" + ID);
    expect(body.state.queue).toHaveLength(1);
    expect(h.sent.map((c) => c.command)).toEqual(["get_queue", "add_to_queue", "get_queue"]);
  });

  it("accepts an open.spotify.com link and the url field", async () => {
    const h = await start();
    const res = await h.call("POST", "/api/queue/add", { url: "https://open.spotify.com/track/" + ID + "?si=1" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).uri).toBe("spotify:track:" + ID);
    expect(h.sent.find((c) => c.command === "add_to_queue")).toEqual({ command: "add_to_queue", uri: "spotify:track:" + ID });
  });

  it.each([
    [{}],
    [{ uri: "" }],
    [{ uri: 5 }],
    [{ uri: "spotify:album:" + ID }],
    [{ uri: "spotify:track:short" }],
    [{ uri: "hello" }],
    [{ uri: "spotify:track:" + ID, extra: 1 }],
    [[1]],
  ])("rejects invalid body %j without touching Soloist", async (body) => {
    const h = await start();
    const res = await h.call("POST", "/api/queue/add", body);
    expect(res.status).toBe(400);
    expect(h.sent).toEqual([]);
  });

  it("rejects a non-JSON body", async () => {
    const h = await start();
    expect((await h.call("POST", "/api/queue/add", "uri=x", TOKEN, "text/plain")).status).toBe(415);
  });

  it("reports idle playback without starting it", async () => {
    const h = await start({ state: { status: "idle", item: null } });
    const body = (await (await h.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID })).json()) as any;
    expect(body.queuedWhileIdle).toBe(true);
    expect(h.sent.map((c) => c.command)).not.toContain("play");
  });

  it("answers 503 when Soloist is down or not paired", async () => {
    const down = await start({ connected: false });
    expect((await down.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID })).status).toBe(503);
    const unpaired = await start({ state: { loggedIn: false } });
    expect((await unpaired.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID })).status).toBe(503);
  });

  it("maps Soloist errors to 502 and rate limits to 429", async () => {
    const failing = await start({ addFails: "cannot add" });
    expect((await failing.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID })).status).toBe(502);
    const limited = await start({ addFails: "429 rate limited" });
    expect((await limited.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID })).status).toBe(429);
  });

  it("rejects GET", async () => {
    const h = await start();
    const res = await h.call("GET", "/api/queue/add");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("pushes an SSE state event after adding", async () => {
    const h = await start();
    const controller = new AbortController();
    const res = await fetch(h.base + "/api/events", { headers: { Authorization: "Bearer " + TOKEN }, signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    while (!text.includes("event: state")) text += decoder.decode((await reader.read()).value);
    await h.call("POST", "/api/queue/add", { uri: "spotify:track:" + ID });
    let next = "";
    while (!next.includes('"uri":"spotify:track:' + ID + '","source"') && !next.includes("Added")) next += decoder.decode((await reader.read()).value);
    expect(next).toContain("event: state");
    controller.abort();
  });
});

describe("capabilities", () => {
  it("reports search and queueAdd", async () => {
    const on = await start();
    expect(((await (await on.call("GET", "/api/state")).json()) as any).capabilities).toMatchObject({ search: true, queueAdd: true, queueRead: true });
    const off = await start({ search: null });
    expect(((await (await off.call("GET", "/api/state")).json()) as any).capabilities).toMatchObject({ search: false, queueAdd: true });
  });
});
