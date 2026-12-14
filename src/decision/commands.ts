import type { ControlName } from "../types.js";

const CONTROLS: Record<string, ControlName> = {
  skip: "skip",
  next: "skip",
  previous: "previous",
  prev: "previous",
  back: "previous",
  "skip all": "stop",
  stop: "stop",
  leave: "leave",
  disconnect: "leave",
  dc: "leave",
  queue: "queue",
  q: "queue",
  pause: "pause",
  resume: "resume",
  unpause: "resume",
  "now playing": "now",
  np: "now",
};

export type ParsedCommand =
  | { kind: "empty" }
  | { kind: "help" }
  | { kind: "bare-play" }
  | { kind: "join" }
  | { kind: "join-spam"; action: "start" | "stop" }
  | { kind: "status" }
  | { kind: "control"; name: ControlName; positions?: number[]; argument?: string }
  | { kind: "audio"; band: AudioBand; adjustment: AudioAdjustment }
  | { kind: "request"; query: string; explicitPlay: boolean };

export type AudioBand = "bass" | "treble" | "volume" | "eq";

export type AudioAdjustment =
  | { mode: "show" }
  | { mode: "set"; value: number }
  | { mode: "delta"; value: number };

/**
 * Controls are the whole message (optional leading ! or .).
 * Anything else is a song request. "play <text>" strips the verb.
 * "skip the current song" is a request, not a skip — only an exact command skips.
 */
export function parseDmCommand(raw: string): ParsedCommand {
  const text = raw.trim();
  if (!text) return { kind: "empty" };
  const stripped = text.replace(/^[!.]\s*/, "");
  const normalized = stripped.toLowerCase();
  if (normalized === "help" || normalized === "commands") return { kind: "help" };
  if (normalized === "join" || normalized === "rejoin") return { kind: "join" };
  const joinSpam = parseJoinSpam(normalized);
  if (joinSpam) return joinSpam;
  if (normalized === "status" || normalized === "spotify" || normalized === "device") return { kind: "status" };
  const control = CONTROLS[normalized];
  if (control) return { kind: "control", name: control };
  const mode = normalized.match(/^(shuffle|repeat|loop)(?:\s+(on|off|all|context|album|playlist|track|song|one|none))?$/);
  if (mode) {
    const name: ControlName = mode[1] === "shuffle" ? "shuffle" : "repeat";
    if (name === "shuffle" && mode[2] && mode[2] !== "on" && mode[2] !== "off") return { kind: "request", query: stripped, explicitPlay: false };
    return mode[2] ? { kind: "control", name, argument: mode[2] } : { kind: "control", name };
  }
  const remove = stripped.match(/^(?:remove|rm|delete)\b([\s\S]*)$/i);
  if (remove) {
    const rest = (remove[1] ?? "").trim();
    if (!rest) return { kind: "control", name: "remove", positions: [] };
    if (/^[\d\s,]+$/.test(rest)) {
      const positions = rest
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((part) => Number(part));
      return { kind: "control", name: "remove", positions };
    }
  }
  const audio = parseAudioCommand(stripped);
  if (audio) return audio;
  const play = stripped.match(/^play\b\s*([\s\S]*)$/i);
  if (play) {
    const query = play[1]?.trim() ?? "";
    if (!query) return { kind: "bare-play" };
    return { kind: "request", query, explicitPlay: true };
  }
  return { kind: "request", query: stripped, explicitPlay: false };
}

/** "join spam", "spam join", "joinspam" start it; adding stop/off/cancel, or "stop join spam", ends it. */
function parseJoinSpam(normalized: string): ParsedCommand | null {
  const text = normalized.replace(/\s+/g, " ");
  if (/^(?:stop|off|cancel|end) (?:join ?spam|spam ?join|spam)$/.test(text)) {
    return { kind: "join-spam", action: "stop" };
  }
  const match = text.match(/^(?:(?:re)?join ?spam|spam ?(?:re)?join)(?: (stop|off|cancel|end))?$/);
  if (!match) return null;
  return { kind: "join-spam", action: match[1] ? "stop" : "start" };
}

function parseAudioCommand(stripped: string): ParsedCommand | null {
  const match = stripped.match(/^(bass|treble|volume|vol|eq|equalizer)\b([\s\S]*)$/i);
  if (!match) return null;
  const word = (match[1] ?? "").toLowerCase();
  const rest = (match[2] ?? "").trim().toLowerCase();
  const band: AudioBand = word === "vol" ? "volume" : word === "equalizer" ? "eq" : (word as AudioBand);
  if (!rest) return { kind: "audio", band, adjustment: { mode: "show" } };
  if (band === "eq") return null;
  if (rest === "up" || rest === "down") {
    const step = band === "volume" ? 10 : 1;
    return { kind: "audio", band, adjustment: { mode: "delta", value: rest === "up" ? step : -step } };
  }
  const relative = rest.match(/^([+-])\s*(\d+(?:\.\d+)?)%?$/);
  if (relative) {
    const magnitude = Number(relative[2]);
    const value = relative[1] === "-" ? -magnitude : magnitude;
    return { kind: "audio", band, adjustment: { mode: "delta", value } };
  }
  const absolute = rest.match(/^=?\s*([+-]?\d+(?:\.\d+)?)%?$/);
  if (absolute) {
    return { kind: "audio", band, adjustment: { mode: "set", value: Number(absolute[1]) } };
  }
  return null;
}
