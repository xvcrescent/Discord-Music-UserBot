/**
 * Spotify Soloist local WebSocket API: message shapes, parsing, and a pure state reducer.
 * Reference: https://developer.spotify.com/documentation/soloist/reference/websocket-api
 */

export type SoloistStatus = "idle" | "playing" | "paused" | "buffering";
export type RepeatMode = "off" | "context" | "track";

export interface SoloistEntity {
  uri: string;
  entityType: string;
  name: string;
  /** Creator names (artists for a track, publisher for an episode). */
  creators: string[];
  durationMs: number | null;
}

export interface SoloistQueueEntry {
  uid: string;
  source: string;
  item: SoloistEntity;
}

export interface SoloistState {
  loggedIn: boolean;
  isActive: boolean;
  deviceName: string;
  status: SoloistStatus;
  item: SoloistEntity | null;
  context: SoloistEntity | null;
  volume: number | null;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Position anchor: position at `timestampMs`, advancing at `speed`. */
  positionMs: number;
  timestampMs: number;
  speed: number;
  upcoming: SoloistQueueEntry[];
}

export const INITIAL_SOLOIST_STATE: SoloistState = {
  loggedIn: false,
  isActive: false,
  deviceName: "",
  status: "idle",
  item: null,
  context: null,
  volume: null,
  shuffle: false,
  repeat: "off",
  positionMs: 0,
  timestampMs: 0,
  speed: 0,
  upcoming: [],
};

export type SoloistEvent =
  | { type: "auth_state"; loggedIn: boolean; isActive: boolean; deviceName: string }
  | {
      type: "playback_state";
      status: SoloistStatus;
      item: SoloistEntity | null;
      context: SoloistEntity | null;
      positionMs: number;
      timestampMs: number;
      speed: number;
      volume: number | null;
      isActive: boolean;
      shuffle: boolean;
      repeat: RepeatMode;
    }
  | { type: "track_changed"; item: SoloistEntity | null }
  | { type: "playback_changed"; status: SoloistStatus }
  | { type: "volume_changed"; volume: number }
  | { type: "device_changed"; isActive: boolean; deviceName: string }
  | { type: "context_changed"; context: SoloistEntity | null }
  | { type: "options_changed"; shuffle: boolean | null; repeat: RepeatMode | null }
  | { type: "position_sync"; positionMs: number; timestampMs: number; speed: number }
  | { type: "queue_changed"; upcoming: SoloistQueueEntry[] }
  | { type: "command_result"; command: string }
  | { type: "error"; message: string }
  | { type: "unknown"; raw: string };

export type SoloistCommand =
  | { command: "get_auth_state" }
  | { command: "get_state" }
  | { command: "get_queue"; limit?: number }
  | { command: "play"; uri?: string }
  | { command: "pause" }
  | { command: "skip_next" }
  | { command: "skip_prev" }
  | { command: "seek"; position_ms: number }
  | { command: "set_volume"; volume: number }
  | { command: "set_shuffle"; enabled: boolean }
  | { command: "set_repeat_context"; enabled: boolean }
  | { command: "set_repeat_track"; enabled: boolean }
  | { command: "add_to_queue"; uri: string }
  | { command: "activate" }
  | { command: "deactivate" };

/** Query commands answer with an event instead of `command_result`. */
export const QUERY_REPLY: Partial<Record<SoloistCommand["command"], SoloistEvent["type"]>> = {
  get_auth_state: "auth_state",
  get_state: "playback_state",
  get_queue: "queue_changed",
};

export function encodeCommand(command: SoloistCommand): string {
  return JSON.stringify({ type: "command", ...command });
}

/** The commands that set a repeat mode, in the order the API docs give. */
export function repeatCommands(mode: RepeatMode): SoloistCommand[] {
  if (mode === "track") {
    return [
      { command: "set_repeat_context", enabled: false },
      { command: "set_repeat_track", enabled: true },
    ];
  }
  return [
    { command: "set_repeat_track", enabled: false },
    { command: "set_repeat_context", enabled: mode === "context" },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function status(value: unknown): SoloistStatus {
  return value === "playing" || value === "paused" || value === "buffering" ? value : "idle";
}

function repeat(value: unknown): RepeatMode | null {
  return value === "off" || value === "context" || value === "track" ? value : null;
}

export function parseEntity(value: unknown): SoloistEntity | null {
  if (!isRecord(value)) return null;
  const uri = str(value.uri);
  const entityType = str(value.entity_type);
  const decorations = isRecord(value.decorations) ? value.decorations : {};
  const identity = isRecord(decorations.identity) ? decorations.identity : {};
  const name = str(identity.name);
  if (!uri && !name) return null;
  const creators = Array.isArray(decorations.creators)
    ? decorations.creators
        .map((creator) => {
          if (!isRecord(creator)) return "";
          const nested = isRecord(creator.entity) ? creator.entity : creator;
          const deco = isRecord(nested.decorations) ? nested.decorations : {};
          const id = isRecord(deco.identity) ? deco.identity : {};
          return str(id.name) || str(deco.name);
        })
        .filter((value) => value.length > 0)
    : [];
  const playback = isRecord(decorations.playback) ? decorations.playback : {};
  const duration = typeof playback.duration_ms === "number" ? playback.duration_ms : null;
  return { uri, entityType, name, creators, durationMs: duration };
}

function parseQueue(value: unknown): SoloistQueueEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: SoloistQueueEntry[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    // Entries carry the entity under `item`; older payloads put it on the entry itself.
    const item = parseEntity(isRecord(raw.item) ? raw.item : raw);
    if (!item) continue;
    entries.push({ uid: str(raw.uid) || item.uri, source: str(raw.source), item });
  }
  return entries;
}

function parsePosition(value: unknown): { positionMs: number; timestampMs: number; speed: number } {
  const position = isRecord(value) ? value : {};
  return {
    positionMs: num(position.position_ms),
    timestampMs: num(position.timestamp_ms),
    speed: num(position.speed),
  };
}

export function parseEvent(raw: string): SoloistEvent {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { type: "unknown", raw: raw.slice(0, 200) };
  }
  if (!isRecord(data)) return { type: "unknown", raw: raw.slice(0, 200) };
  switch (data.type) {
    case "auth_state":
      return {
        type: "auth_state",
        loggedIn: data.logged_in === true,
        isActive: data.is_active === true,
        deviceName: str(data.device_name),
      };
    case "playback_state": {
      const options = isRecord(data.options) ? data.options : {};
      return {
        type: "playback_state",
        status: status(data.status),
        item: parseEntity(data.item),
        context: parseEntity(data.context),
        ...parsePosition(data.position),
        volume: typeof data.volume === "number" ? data.volume : null,
        isActive: data.is_active === true,
        shuffle: options.shuffle === true,
        repeat: repeat(options.repeat) ?? "off",
      };
    }
    case "track_changed":
      return { type: "track_changed", item: parseEntity(data.item) };
    case "playback_changed":
      return { type: "playback_changed", status: status(data.status) };
    case "volume_changed":
      return { type: "volume_changed", volume: num(data.volume) };
    case "device_changed":
      return { type: "device_changed", isActive: data.is_active === true, deviceName: str(data.device_name) };
    case "context_changed":
      return { type: "context_changed", context: parseEntity(data.context) };
    case "options_changed": {
      const options = isRecord(data.options) ? data.options : {};
      return {
        type: "options_changed",
        shuffle: typeof options.shuffle === "boolean" ? options.shuffle : null,
        repeat: repeat(options.repeat),
      };
    }
    case "position_sync":
      return { type: "position_sync", ...parsePosition(data.position) };
    case "queue_changed":
      return { type: "queue_changed", upcoming: parseQueue(data.upcoming) };
    case "command_result":
      return { type: "command_result", command: str(data.command) };
    case "error":
      return { type: "error", message: str(data.message) || "unknown error" };
    default:
      return { type: "unknown", raw: raw.slice(0, 200) };
  }
}

export function reduceState(state: SoloistState, event: SoloistEvent): SoloistState {
  switch (event.type) {
    case "auth_state":
      return {
        ...(event.loggedIn ? state : { ...INITIAL_SOLOIST_STATE }),
        loggedIn: event.loggedIn,
        isActive: event.isActive,
        deviceName: event.deviceName || state.deviceName,
      };
    case "playback_state":
      return {
        ...state,
        status: event.status,
        item: event.item,
        context: event.context,
        positionMs: event.positionMs,
        timestampMs: event.timestampMs,
        speed: event.speed,
        volume: event.volume ?? state.volume,
        isActive: event.isActive,
        shuffle: event.shuffle,
        repeat: event.repeat,
      };
    case "track_changed":
      return { ...state, item: event.item };
    case "playback_changed":
      return { ...state, status: event.status };
    case "volume_changed":
      return { ...state, volume: event.volume };
    case "device_changed":
      return { ...state, isActive: event.isActive, deviceName: event.deviceName || state.deviceName };
    case "context_changed":
      return { ...state, context: event.context };
    case "options_changed":
      return { ...state, shuffle: event.shuffle ?? state.shuffle, repeat: event.repeat ?? state.repeat };
    case "position_sync":
      return { ...state, positionMs: event.positionMs, timestampMs: event.timestampMs, speed: event.speed };
    case "queue_changed":
      return { ...state, upcoming: event.upcoming };
    default:
      return state;
  }
}

/** Interpolated playback position. */
export function currentPositionMs(state: Pick<SoloistState, "positionMs" | "timestampMs" | "speed">, now: number): number {
  if (state.speed <= 0 || state.timestampMs <= 0) return Math.max(0, state.positionMs);
  return Math.max(0, state.positionMs + (now - state.timestampMs) * state.speed);
}

/** True while the bot should be sending audio into the voice channel. */
export function audioShouldFlow(state: Pick<SoloistState, "loggedIn" | "isActive" | "status">): boolean {
  return state.loggedIn && state.isActive && (state.status === "playing" || state.status === "buffering");
}

export function entityLabel(entity: Pick<SoloistEntity, "name" | "creators">): string {
  const artist = entity.creators.join(", ");
  return artist ? `${artist} — ${entity.name}` : entity.name;
}
