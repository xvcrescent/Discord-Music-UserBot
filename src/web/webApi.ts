import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  EQ_MAX_DB,
  EQ_MIN_DB,
  VOLUME_MAX,
  VOLUME_MIN,
  BAND_COUNT,
  BAND_FREQUENCIES,
  BAND_MAX_DB,
  BAND_MIN_DB,
  PREAMP_MAX_DB,
  PREAMP_MIN_DB,
  type EqPatch,
  type EqSettings,
} from "../audio/equalizer.js";
import { repeatCommands, type RepeatMode, type SoloistCommand, type SoloistState } from "../soloist/protocol.js";
import type { VoicePresence } from "../types.js";
import type { SpotifySearchTrack } from "../spotify/client.js";

export const DEFAULT_WEB_API_PORT = 3870;
export const WEB_API_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;
const QUEUE_LIMIT = 50;
const SSE_HEARTBEAT_MS = 15_000;
const SSE_DEBOUNCE_MS = 150;
const MAX_QUERY_LENGTH = 200;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 10; // Spotify rejects search limits above 10 for this app ("Invalid limit")

/** spotify:track:<id> or an open.spotify.com/track/<id> link (intl-xx prefix and query ok) -> spotify:track:<id>. */
export function normalizeTrackUri(raw: string): string | null {
  const text = raw.trim();
  const uri = text.match(/^spotify:track:([A-Za-z0-9]{22})$/);
  if (uri) return "spotify:track:" + uri[1];
  const link = text.match(/^https?:\/\/(?:open\.)?spotify\.com\/(?:intl-[a-zA-Z-]+\/)?track\/([A-Za-z0-9]{22})(?:[/?#].*)?$/);
  if (link) return "spotify:track:" + link[1];
  return null;
}

export interface WebApiDeps {
  soloist: {
    isConnected(): boolean;
    readonly state: SoloistState;
    send(command: SoloistCommand): Promise<unknown>;
  };
  equalizer: {
    update?(patch: EqPatch): EqSettings;
    snapshot(): EqSettings;
    setBass(db: number): EqSettings;
    setTreble(db: number): EqSettings;
    setVolume(percent: number): EqSettings;
  };
  voicePresence(): VoicePresence | null;
  /** true when the voice media connection is carrying audio right now. */
  voiceMediaOpen(): boolean;
  artwork: ArtworkLookup;
  /** Spotify Web API search; null/undefined when the client id/secret are not configured. */
  search?: { searchTracks(query: string, limit: number): Promise<SpotifySearchTrack[]> } | null;
  startedAtMs: number;
  now?: () => number;
  log?: (line: string) => void;
  version?: string;
}

interface HttpError extends Error {
  status: number;
  code: string;
}

function httpError(status: number, code: string, message: string): HttpError {
  return Object.assign(new Error(message), { status, code });
}

export function resolveWebApiPort(env: Record<string, string | undefined>): number | null {
  const raw = (env.WEB_API_PORT ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return null;
  if (!raw) return DEFAULT_WEB_API_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return DEFAULT_WEB_API_PORT;
  return port;
}

/** WEB_API_TOKEN wins; otherwise the token file (data/.web-api-token). Empty = refuse to start. */
export function loadWebApiToken(env: Record<string, string | undefined>, tokenFile: string): string | null {
  const fromEnv = (env.WEB_API_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    if (!existsSync(tokenFile)) return null;
    const value = readFileSync(tokenFile, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- artwork

export interface Artwork {
  url: string;
  width: number | null;
  height: number | null;
}

/** Album art from Spotify's public oEmbed endpoint (no API keys needed). Cached per track URI. */
export class ArtworkLookup {
  private readonly cache = new Map<string, Artwork | null>();
  private readonly pending = new Map<string, Promise<Artwork | null>>();
  private readonly failedAt = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  onResolved(listener: () => void): void {
    this.listeners.add(listener);
  }

  static spotifyUrl(uri: string): string | null {
    const match = uri.match(/^spotify:(track|episode):([A-Za-z0-9]+)$/);
    return match ? `https://open.spotify.com/${match[1]}/${match[2]}` : null;
  }

  /** Cached art, or undefined while it has not been looked up yet. Starts the lookup. */
  get(uri: string): Artwork | null | undefined {
    if (this.cache.has(uri)) return this.cache.get(uri);
    const failed = this.failedAt.get(uri);
    if (failed !== undefined && this.now() - failed < 60_000) return null;
    void this.lookup(uri);
    return undefined;
  }

  private lookup(uri: string): Promise<Artwork | null> {
    const running = this.pending.get(uri);
    if (running) return running;
    const url = ArtworkLookup.spotifyUrl(uri);
    if (!url) {
      this.cache.set(uri, null);
      return Promise.resolve(null);
    }
    const job = (async () => {
      try {
        const response = await this.fetchImpl(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {
          signal: AbortSignal.timeout(5000),
        });
        if (response.status === 404) {
          this.cache.set(uri, null);
          return null;
        }
        if (!response.ok) throw new Error(`oembed ${response.status}`);
        const body = (await response.json()) as { thumbnail_url?: unknown; thumbnail_width?: unknown; thumbnail_height?: unknown };
        const art: Artwork | null =
          typeof body.thumbnail_url === "string" && body.thumbnail_url
            ? {
                url: body.thumbnail_url,
                width: typeof body.thumbnail_width === "number" ? body.thumbnail_width : null,
                height: typeof body.thumbnail_height === "number" ? body.thumbnail_height : null,
              }
            : null;
        this.cache.set(uri, art);
        if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string);
        for (const listener of this.listeners) listener();
        return art;
      } catch {
        this.failedAt.set(uri, this.now());
        return null;
      } finally {
        this.pending.delete(uri);
      }
    })();
    this.pending.set(uri, job);
    return job;
  }
}

// ---------------------------------------------------------------- state

export function spotifyWebUrl(uri: string): string | null {
  return ArtworkLookup.spotifyUrl(uri);
}

function entityJson(item: SoloistState["item"], artwork: ArtworkLookup) {
  if (!item) return null;
  const art = item.uri ? artwork.get(item.uri) : null;
  return {
    uri: item.uri || null,
    url: item.uri ? spotifyWebUrl(item.uri) : null,
    type: item.entityType || null,
    title: item.name || null,
    artists: [...item.creators],
    durationMs: item.durationMs,
    artworkUrl: art?.url ?? null,
    artwork: art ?? null,
  };
}

/** Current position, advanced from Soloist's anchor when playing. */
export function currentPositionMs(state: SoloistState, now: number): number {
  let position = state.positionMs;
  if (state.status === "playing" && state.timestampMs > 0 && state.speed > 0) {
    position += (now - state.timestampMs) * state.speed;
  }
  const duration = state.item?.durationMs ?? null;
  position = Math.max(0, Math.round(position));
  return duration !== null && duration > 0 ? Math.min(position, duration) : position;
}

export function buildState(deps: WebApiDeps): Record<string, unknown> {
  const now = (deps.now ?? Date.now)();
  const state = deps.soloist.state;
  const presence = deps.voicePresence();
  const track = entityJson(state.item, deps.artwork);
  const contextIsAlbum = state.context?.entityType === "album";
  const isPlaying = state.status === "playing";
  return {
    updatedAtMs: now,
    spotify: {
      connected: deps.soloist.isConnected(),
      loggedIn: state.loggedIn,
      active: state.isActive,
      deviceName: state.deviceName || null,
    },
    playback: {
      status: state.status,
      isPlaying,
      isPaused: state.status === "paused",
      hasTrack: state.item !== null,
      shuffle: state.shuffle,
      repeat: state.repeat,
    },
    track: track
      ? {
          ...track,
          album: contextIsAlbum ? state.context?.name || null : null,
          albumUri: contextIsAlbum ? state.context?.uri || null : null,
        }
      : null,
    context: state.context
      ? {
          uri: state.context.uri || null,
          type: state.context.entityType || null,
          name: state.context.name || null,
        }
      : null,
    progress: {
      positionMs: currentPositionMs(state, now),
      durationMs: state.item?.durationMs ?? null,
      updatedAtMs: now,
      isPlaying,
      speed: state.speed,
    },
    queue: state.upcoming.slice(0, QUEUE_LIMIT).map((entry) => ({
      uid: entry.uid,
      source: entry.source || null,
      ...entityJson(entry.item, deps.artwork),
    })),
    audio: audioJson(deps.equalizer.snapshot()),
    voice: {
      connected: presence !== null,
      mediaOpen: presence !== null && deps.voiceMediaOpen(),
      guildId: presence?.guildId ?? null,
      guildName: presence?.guildName ?? null,
      channelId: presence?.channelId ?? null,
      channelName: presence?.channelName ?? null,
    },
    capabilities: {
      play: true,
      pause: true,
      next: true,
      previous: true,
      seek: true,
      shuffle: true,
      repeat: ["off", "context", "track"],
      volume: true,
      bass: true,
      treble: true,
      queueRead: true,
      queueEdit: false,
      queueAdd: true,
      search: Boolean(deps.search),
      artwork: true,
    },
  };
}

function audioJson(settings: EqSettings) {
  return {
    volume: settings.volume,
    bassDb: settings.bassDb,
    trebleDb: settings.trebleDb,
    eqEnabled: settings.eqEnabled ?? true,
    preampDb: settings.preampDb ?? 0,
    bands: settings.bands ? [...settings.bands] : Array<number>(BAND_COUNT).fill(0),
    bandFrequencies: [...BAND_FREQUENCIES],
    limiterEnabled: settings.limiterEnabled ?? false,
    ranges: {
      volume: { min: VOLUME_MIN, max: VOLUME_MAX, step: 1, unit: "%" },
      bassDb: { min: EQ_MIN_DB, max: EQ_MAX_DB, step: 0.1, unit: "dB" },
      trebleDb: { min: EQ_MIN_DB, max: EQ_MAX_DB, step: 0.1, unit: "dB" },
      preampDb: { min: PREAMP_MIN_DB, max: PREAMP_MAX_DB, step: 0.1, unit: "dB" },
      bands: { min: BAND_MIN_DB, max: BAND_MAX_DB, step: 0.1, unit: "dB", count: BAND_COUNT },
    },
  };
}

const AUDIO_FIELDS = ["volume", "bassDb", "trebleDb", "eqEnabled", "preampDb", "bands", "limiterEnabled"];

/**
 * bands: an array of 10 numbers, or an object keyed by frequency ({"31": 2, "62": -1});
 * object keys left out keep their current value.
 */
function parseBands(value: unknown, current: number[]): number[] {
  const check = (v: unknown, label: string) => numberField(v, label);
  if (Array.isArray(value)) {
    if (value.length !== BAND_COUNT) {
      throw httpError(400, "invalid_value", `bands must have exactly ${BAND_COUNT} numbers.`);
    }
    return value.map((v, i) => check(v, `bands[${i}]`));
  }
  if (typeof value === "object" && value !== null) {
    const next = [...current];
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const index = (BAND_FREQUENCIES as readonly number[]).indexOf(Number(key));
      if (index < 0 || String(Number(key)) !== key) {
        throw httpError(400, "invalid_value", `Unknown band "${key}". Use ${BAND_FREQUENCIES.join(", ")}.`);
      }
      next[index] = check(v, `bands["${key}"]`);
    }
    return next;
  }
  throw httpError(400, "invalid_value", "bands must be an array of 10 numbers or an object keyed by frequency.");
}

// ---------------------------------------------------------------- validation

function requireObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw httpError(400, "invalid_body", "Send a JSON object body.");
  }
  return body as Record<string, unknown>;
}

function numberField(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw httpError(400, "invalid_value", `${name} must be a number.`);
  }
  return value;
}

function boolField(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw httpError(400, "invalid_value", `${name} must be true or false.`);
  return value;
}

function rejectUnknown(body: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw httpError(400, "unknown_field", `Unknown field "${key}". Allowed: ${allowed.join(", ")}.`);
    }
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, "body_too_large", "Request body is too large.");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const type = String(req.headers["content-type"] ?? "");
  if (!/application\/json/i.test(type)) {
    throw httpError(415, "unsupported_media_type", "Send the body as application/json.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, "invalid_json", "The body is not valid JSON.");
  }
}

// ---------------------------------------------------------------- server

export interface WebApiServer {
  server: Server;
  close(): Promise<void>;
  /** Tell SSE clients the state changed (debounced). */
  notify(): void;
}

export function createWebApi(deps: WebApiDeps, token: string): WebApiServer {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const sseClients = new Set<ServerResponse>();
  let debounce: ReturnType<typeof setTimeout> | null = null;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    });
    res.end(text);
  };

  const stateEvent = () => `event: state\ndata: ${JSON.stringify(buildState(deps))}\n\n`;

  const notify = () => {
    if (sseClients.size === 0 || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      const payload = stateEvent();
      for (const client of sseClients) client.write(payload);
    }, SSE_DEBOUNCE_MS);
    debounce.unref?.();
  };
  deps.artwork.onResolved(notify);

  const soloistReady = () => {
    if (!deps.soloist.isConnected()) throw httpError(503, "soloist_unavailable", "Spotify Soloist is not connected.");
    if (!deps.soloist.state.loggedIn) throw httpError(503, "spotify_not_paired", "Soloist is not paired with Spotify.");
  };

  const runSoloist = async (commands: SoloistCommand[]) => {
    soloistReady();
    try {
      for (const command of commands) await deps.soloist.send(command);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/429|rate.?limit/i.test(text)) throw httpError(429, "rate_limited", "Spotify is rate limiting commands. Try again shortly.");
      throw httpError(502, "soloist_error", "Spotify did not accept that command.");
    }
  };

  // Soloist only sends the queue when asked (or when it changes), so read it on demand, at most every few seconds.
  let queueFetchedAt = 0;
  let queueFetch: Promise<void> | null = null;
  const refreshQueue = async (force = false) => {
    if (!deps.soloist.isConnected() || !deps.soloist.state.loggedIn) return;
    if (!force && now() - queueFetchedAt < 3_000) return;
    if (force && queueFetch) await queueFetch;
    if (force && !deps.soloist.isConnected()) return;
    if (!queueFetch) {
      queueFetchedAt = now();
      queueFetch = deps.soloist
        .send({ command: "get_queue", limit: QUEUE_LIMIT })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          queueFetch = null;
        });
    }
    await queueFetch;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";

    if (path === "/api/health" && method === "GET") {
      return send(res, 200, {
        ok: true,
        service: "discord-music-bot",
        version: deps.version ?? null,
        uptimeSec: Math.round((now() - deps.startedAtMs) / 1000),
        soloistConnected: deps.soloist.isConnected(),
      });
    }

    if (!path.startsWith("/api/")) throw httpError(404, "not_found", "No such endpoint.");
    const auth = String(req.headers.authorization ?? "");
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match || !tokenMatches(match[1]!.trim(), token)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="music-bot"');
      throw httpError(401, "unauthorized", "Send Authorization: Bearer <token>.");
    }

    if ((path === "/api/state" || path === "/api/now-playing" || path === "/api/queue" || path === "/api/events") && method === "GET") {
      await refreshQueue();
    }
    if ((path === "/api/state" || path === "/api/now-playing") && method === "GET") {
      return send(res, 200, buildState(deps));
    }
    if (path === "/api/search") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        throw httpError(405, "method_not_allowed", method + " is not allowed here.");
      }
      const query = (url.searchParams.get("q") ?? "").trim();
      if (!query) throw httpError(400, "missing_query", "Send a non-empty q parameter.");
      if (query.length > MAX_QUERY_LENGTH) {
        throw httpError(400, "query_too_long", "q must be at most " + MAX_QUERY_LENGTH + " characters.");
      }
      let limit = SEARCH_DEFAULT_LIMIT;
      const rawLimit = url.searchParams.get("limit");
      if (rawLimit !== null && rawLimit.trim() !== "") {
        if (!/^\d+$/.test(rawLimit.trim())) throw httpError(400, "invalid_limit", "limit must be a whole number.");
        limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, Number(rawLimit.trim())));
      }
      if (!deps.search) {
        throw httpError(503, "search_not_configured", "Spotify search is not configured on the bot (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET).");
      }
      let tracks: SpotifySearchTrack[];
      try {
        tracks = await deps.search.searchTracks(query, limit);
      } catch (error) {
        const status = (error as { status?: number }).status ?? 0;
        const text = error instanceof Error ? error.message : String(error);
        if (status === 429 || /\b429\b|rate.?limit/i.test(text)) {
          throw httpError(429, "rate_limited", "Spotify is rate limiting searches. Try again shortly.");
        }
        log("search failed: " + text);
        throw httpError(502, "spotify_error", "Spotify search failed.");
      }
      return send(res, 200, { ok: true, query, limit, tracks });
    }

    if (path === "/api/queue/add") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        throw httpError(405, "method_not_allowed", method + " is not allowed here.");
      }
      const body = requireObject(await readBody(req));
      rejectUnknown(body, ["uri", "url"]);
      const raw = body.uri ?? body.url;
      if (typeof raw !== "string" || !raw.trim()) throw httpError(400, "invalid_uri", "Send uri as a Spotify track URI or open.spotify.com track link.");
      const uri = normalizeTrackUri(raw);
      if (!uri) throw httpError(400, "invalid_uri", "Only Spotify tracks can be queued (spotify:track:<id> or https://open.spotify.com/track/<id>).");
      soloistReady();
      const before = deps.soloist.state;
      const wasIdle = !before.item || before.status === "idle" || !before.isActive;
      try {
        await deps.soloist.send({ command: "add_to_queue", uri });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (/429|rate.?limit/i.test(text)) throw httpError(429, "rate_limited", "Spotify is rate limiting commands. Try again shortly.");
        log("queue add failed: " + text);
        throw httpError(502, "soloist_error", "Spotify did not accept that track.");
      }
      log("track added to the queue from the web API");
      await refreshQueue(true);
      const state = buildState(deps);
      notify();
      return send(res, 200, {
        ok: true,
        uri,
        // Nothing was loaded, so the track waits in the queue until playback starts.
        queuedWhileIdle: wasIdle,
        queue: state.queue,
        state,
      });
    }

    if (path === "/api/queue" && method === "GET") {
      const state = buildState(deps);
      return send(res, 200, { updatedAtMs: state.updatedAtMs, track: state.track, queue: state.queue });
    }
    if (path === "/api/audio" && method === "GET") {
      return send(res, 200, audioJson(deps.equalizer.snapshot()));
    }

    if (path === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 3000\n\n");
      res.write(stateEvent());
      sseClients.add(res);
      const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
      heartbeat.unref?.();
      req.on("close", () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      });
      return;
    }

    if (path === "/api/audio" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const body = requireObject(await readBody(req));
      rejectUnknown(body, AUDIO_FIELDS);
      if (!AUDIO_FIELDS.some((field) => body[field] !== undefined)) {
        throw httpError(400, "invalid_body", `Send at least one of ${AUDIO_FIELDS.join(", ")}.`);
      }
      const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
      // Validate everything before changing anything.
      const patch: EqPatch = {};
      if (body.volume !== undefined) patch.volume = clamp(numberField(body.volume, "volume"), VOLUME_MIN, VOLUME_MAX);
      if (body.bassDb !== undefined) patch.bassDb = clamp(numberField(body.bassDb, "bassDb"), EQ_MIN_DB, EQ_MAX_DB);
      if (body.trebleDb !== undefined) patch.trebleDb = clamp(numberField(body.trebleDb, "trebleDb"), EQ_MIN_DB, EQ_MAX_DB);
      if (body.preampDb !== undefined) patch.preampDb = clamp(numberField(body.preampDb, "preampDb"), PREAMP_MIN_DB, PREAMP_MAX_DB);
      if (body.eqEnabled !== undefined) patch.eqEnabled = boolField(body.eqEnabled, "eqEnabled");
      if (body.limiterEnabled !== undefined) patch.limiterEnabled = boolField(body.limiterEnabled, "limiterEnabled");
      if (body.bands !== undefined) {
        patch.bands = parseBands(body.bands, deps.equalizer.snapshot().bands ?? []).map((db) => clamp(db, BAND_MIN_DB, BAND_MAX_DB));
      }
      if (deps.equalizer.update) {
        deps.equalizer.update(patch);
      } else {
        if (patch.bassDb !== undefined) deps.equalizer.setBass(patch.bassDb);
        if (patch.trebleDb !== undefined) deps.equalizer.setTreble(patch.trebleDb);
        if (patch.volume !== undefined) deps.equalizer.setVolume(patch.volume);
      }
      log(`audio updated from the web API: ${JSON.stringify(Object.keys(body))}`);
      notify();
      return send(res, 200, { ok: true, audio: audioJson(deps.equalizer.snapshot()) });
    }

    if (path.startsWith("/api/playback/") && method === "POST") {
      const action = path.slice("/api/playback/".length);
      const body = requireObject(await readBody(req));
      const state = deps.soloist.state;
      switch (action) {
        case "play":
          rejectUnknown(body, []);
          await runSoloist([{ command: "play" }]);
          break;
        case "pause":
          rejectUnknown(body, []);
          await runSoloist([{ command: "pause" }]);
          break;
        case "toggle":
          rejectUnknown(body, []);
          await runSoloist([{ command: state.status === "playing" ? "pause" : "play" }]);
          break;
        case "next":
          rejectUnknown(body, []);
          await runSoloist([{ command: "skip_next" }]);
          break;
        case "previous":
          rejectUnknown(body, []);
          await runSoloist([{ command: "skip_prev" }]);
          break;
        case "seek": {
          rejectUnknown(body, ["positionMs"]);
          if (body.positionMs === undefined) throw httpError(400, "invalid_body", "Send positionMs.");
          const duration = state.item?.durationMs ?? null;
          let position = Math.max(0, Math.round(numberField(body.positionMs, "positionMs")));
          if (duration !== null && duration > 0) position = Math.min(position, duration);
          await runSoloist([{ command: "seek", position_ms: position }]);
          break;
        }
        case "shuffle": {
          rejectUnknown(body, ["enabled"]);
          const enabled = body.enabled === undefined ? !state.shuffle : boolField(body.enabled, "enabled");
          await runSoloist([{ command: "set_shuffle", enabled }]);
          break;
        }
        case "repeat": {
          rejectUnknown(body, ["mode"]);
          let mode: RepeatMode;
          if (body.mode === undefined) {
            mode = state.repeat === "off" ? "context" : state.repeat === "context" ? "track" : "off";
          } else if (body.mode === "off" || body.mode === "context" || body.mode === "track") {
            mode = body.mode;
          } else {
            throw httpError(400, "invalid_value", 'mode must be "off", "context", or "track".');
          }
          await runSoloist(repeatCommands(mode));
          break;
        }
        default:
          throw httpError(404, "not_found", "No such playback action.");
      }
      log(`playback ${action} from the web API`);
      notify();
      return send(res, 200, { ok: true, action, state: buildState(deps) });
    }

    const known = ["/api/state", "/api/now-playing", "/api/queue", "/api/audio", "/api/events", "/api/search", "/api/queue/add"].includes(path) ||
      path.startsWith("/api/playback/");
    if (known) {
      res.setHeader("Allow", path.startsWith("/api/playback/") ? "POST" : path === "/api/audio" ? "GET, PUT, PATCH, POST" : "GET");
      throw httpError(405, "method_not_allowed", `${method} is not allowed here.`);
    }
    throw httpError(404, "not_found", "No such endpoint.");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const known = error as Partial<HttpError>;
      const status = typeof known.status === "number" ? known.status : 500;
      if (status >= 500) log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        send(res, status, {
          ok: false,
          error: {
            code: known.code ?? "internal_error",
            message: status === 500 ? "Internal error." : (known.message ?? "Error"),
          },
        });
      } else {
        res.end();
      }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;

  return {
    server,
    notify,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of sseClients) client.end();
        sseClients.clear();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** Starts the API on 127.0.0.1 only. Never throws into the bot: a failure is logged and the bot keeps running. */
export function startWebApi(options: {
  deps: WebApiDeps;
  env: Record<string, string | undefined>;
  tokenFile: string;
}): WebApiServer | null {
  const log = options.deps.log ?? (() => undefined);
  const port = resolveWebApiPort(options.env);
  if (port === null) {
    log("web API is off (WEB_API_PORT=off)");
    return null;
  }
  const token = loadWebApiToken(options.env, options.tokenFile);
  if (!token) {
    log("web API not started: no token in WEB_API_TOKEN or data/.web-api-token");
    return null;
  }
  if (token.length < 16) {
    log("web API not started: the token is too short (use at least 16 characters)");
    return null;
  }
  const api = createWebApi(options.deps, token);
  api.server.on("error", (error: NodeJS.ErrnoException) => {
    log(`web API could not listen on ${WEB_API_HOST}:${port}: ${error.code ?? error.message}`);
  });
  api.server.listen(port, WEB_API_HOST, () => log(`web API listening on http://${WEB_API_HOST}:${port}`));
  return api;
}
