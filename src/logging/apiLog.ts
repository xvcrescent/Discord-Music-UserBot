import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

export type ApiRequestType = "REST" | "GATEWAY" | "VOICE-GW";

export interface ApiLogEntry {
  type: ApiRequestType;
  /** HTTP method for REST, opcode name for gateway sends. */
  method: string;
  /** Route for REST, host for gateway sends. */
  target: string;
  /** HTTP status, or null for gateway sends and failed requests. */
  status: number | null;
  /** Milliseconds until the response (or the error). */
  durationMs: number | null;
  /** Extra note, for example "network error". */
  note?: string;
  at?: Date;
}

export interface ApiLogWriterOptions {
  filePath: string;
  rotatedPath?: string;
  maxBytes?: number;
  flushMs?: number;
  /** Secrets (tokens, keys) that must never appear in the log. */
  secrets?: readonly string[];
  /** Tried in order when writing to `filePath` fails (for example Controlled Folder Access). */
  fallbackPaths?: readonly string[];
  /** Where diagnostics go. Defaults to console.log, which start-bot.ps1 copies into bot.log. */
  report?: (line: string) => void;
  /** Minimum time between repeated write-error messages. */
  errorReportMs?: number;
}

export interface LogTarget {
  filePath: string;
  rotatedPath: string;
}

const TEN_MB = 10 * 1024 * 1024;
const MAX_QUEUED_LINES = 5000;

/** Discord user/bot tokens: three base64url parts separated by dots. */
const DISCORD_TOKEN = /[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}/g;
const SOLOIST_KEY = /spak_[A-Za-z0-9_-]{8,}/g;
const MFA_TOKEN = /mfa\.[\w-]{20,}/g;
/** Authorization-style values, for example "Bot abc" or "Bearer abc". */
const AUTH_VALUE = /\b(bot|bearer)\s+[\w.\-=+/]{8,}/gi;

export function redactApiText(input: string, secrets: readonly string[] = []): string {
  let text = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(AUTH_VALUE, "$1 [redacted]")
    .replace(MFA_TOKEN, "[redacted]")
    .replace(DISCORD_TOKEN, "[redacted]")
    .replace(SOLOIST_KEY, "[redacted]");
}

const SENSITIVE_QUERY_KEYS = new Set(["token", "access_token", "session_id", "session", "key", "password", "code"]);

/**
 * Path with IDs kept. Query parameters that can carry credentials are masked; other
 * query parameters (limit, with_counts, …) stay so the route is still recognisable.
 */
export function sanitizeRoute(pathWithQuery: string): string {
  const q = pathWithQuery.indexOf("?");
  let path = q === -1 ? pathWithQuery : pathWithQuery.slice(0, q);
  // Webhook and interaction tokens live in the path: /webhooks/{id}/{token}
  path = path.replace(/(\/(?:webhooks|interactions)\/\d+\/)[^/?#]+/i, "$1[redacted]");
  // Invite codes and gift codes are credentials too.
  path = path.replace(/(\/invites\/)[^/?#]+/i, "$1[redacted]");
  if (q === -1) return path;
  const params = new URLSearchParams(pathWithQuery.slice(q + 1));
  const parts: string[] = [];
  for (const [key, value] of params) {
    parts.push(SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) ? `${key}=[redacted]` : `${key}=${value}`);
  }
  return parts.length > 0 ? `${path}?${parts.join("&")}` : path;
}

const GATEWAY_OPCODES: Record<number, string> = {
  0: "DISPATCH",
  1: "HEARTBEAT",
  2: "IDENTIFY",
  3: "PRESENCE_UPDATE",
  4: "VOICE_STATE_UPDATE",
  6: "RESUME",
  8: "REQUEST_GUILD_MEMBERS",
  31: "REQUEST_SOUNDBOARD_SOUNDS",
  43: "REQUEST_CHANNEL_INFO",
};

const VOICE_OPCODES: Record<number, string> = {
  0: "IDENTIFY",
  1: "SELECT_PROTOCOL",
  3: "HEARTBEAT",
  5: "SPEAKING",
  7: "RESUME",
  21: "DAVE_PREPARE_TRANSITION",
  22: "DAVE_EXECUTE_TRANSITION",
  23: "DAVE_TRANSITION_READY",
  24: "DAVE_PREPARE_EPOCH",
  25: "DAVE_MLS_EXTERNAL_SENDER",
  26: "DAVE_MLS_KEY_PACKAGE",
  27: "DAVE_MLS_PROPOSALS",
  28: "DAVE_MLS_COMMIT_WELCOME",
  29: "DAVE_MLS_ANNOUNCE_COMMIT_TRANSITION",
  30: "DAVE_MLS_WELCOME",
  31: "DAVE_MLS_INVALID_COMMIT_WELCOME",
};

function opcodeName(table: Record<number, string>, op: unknown): string {
  if (typeof op !== "number" || !Number.isFinite(op)) return "UNKNOWN";
  return table[op] ?? `OP_${op}`;
}

/** Reads only the opcode from a gateway frame. Never returns payload contents. */
export function gatewayOpcodeName(data: unknown): string {
  if (typeof data === "string") {
    const match = /"op"\s*:\s*(\d+)/.exec(data.slice(0, 200));
    return match ? opcodeName(GATEWAY_OPCODES, Number(match[1])) : "UNKNOWN";
  }
  return "BINARY";
}

/** Voice frames: JSON text, or a binary DAVE frame whose first byte is the opcode. */
export function voiceOpcodeName(data: unknown): string {
  if (typeof data === "string") {
    const match = /"op"\s*:\s*(\d+)/.exec(data.slice(0, 200));
    return match ? opcodeName(VOICE_OPCODES, Number(match[1])) : "UNKNOWN";
  }
  if (data instanceof Uint8Array && data.byteLength > 0) return opcodeName(VOICE_OPCODES, data[0]);
  if (data instanceof ArrayBuffer && data.byteLength > 0) return opcodeName(VOICE_OPCODES, new Uint8Array(data)[0]);
  return "BINARY";
}

const DISCORD_HOST = /(^|\.)(discord\.com|discordapp\.com|discordapp\.net|discord\.gg|discord\.media)$/i;

export function isDiscordHost(host: string): boolean {
  return DISCORD_HOST.test(host.toLowerCase());
}

/** GATEWAY for the main gateway, VOICE-GW for voice servers, null for anything else. */
export function classifySocket(url: string | undefined): { type: ApiRequestType; host: string } | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!isDiscordHost(host)) return null;
  if (host === "gateway.discord.gg" || host.startsWith("gateway-")) return { type: "GATEWAY", host };
  return { type: "VOICE-GW", host };
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** ISO 8601 in the local time zone, with its UTC offset. */
export function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** One log location. The rotated copy sits next to it as API.log.1. */
export function logTarget(filePath: string): LogTarget {
  return { filePath, rotatedPath: `${filePath}.1` };
}

function errorText(error: unknown): string {
  const e = error as { code?: string; message?: string } | null;
  const message = (e?.message ?? String(error)).replace(/\s+/g, " ").trim();
  const code = e?.code && !message.startsWith(`${e.code}`) ? `${e.code} ` : "";
  return `${code}${message}`;
}

/**
 * Buffered, asynchronous API.log writer. Logging never throws and never blocks callers:
 * lines are queued and appended in the background. Rotates to API.log.1 at ~10 MB.
 * When a location can't be written, it moves to the next fallback and says so on the console.
 */
export class ApiLogWriter {
  private queue: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private size: number | null = null;
  private dropped = 0;
  private readonly targets: LogTarget[];
  private targetIndex = 0;
  private firstWriteReported = false;
  private lastErrorReportAt = Number.NEGATIVE_INFINITY;
  private suppressedErrors = 0;
  private retryRounds = 0;
  readonly totals: Record<ApiRequestType, number> = { REST: 0, GATEWAY: 0, "VOICE-GW": 0 };
  readonly rateLimited = { count: 0 };
  private recent: number[] = [];

  constructor(private readonly options: ApiLogWriterOptions) {
    const seen = new Set<string>();
    this.targets = [];
    for (const filePath of [options.filePath, ...(options.fallbackPaths ?? [])]) {
      const key = path.resolve(filePath).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      this.targets.push(
        filePath === options.filePath && options.rotatedPath
          ? { filePath, rotatedPath: options.rotatedPath }
          : logTarget(filePath),
      );
    }
  }

  private get maxBytes(): number {
    return this.options.maxBytes ?? TEN_MB;
  }

  /** The log file currently in use. */
  currentPath(): string {
    return this.targets[this.targetIndex]!.filePath;
  }

  private report(line: string): void {
    try {
      (this.options.report ?? ((text: string) => console.log(text)))(line);
    } catch {
      // ignore
    }
  }

  /**
   * Writes the startup marker synchronously so a failure shows up right away. Prints
   * `[api-log] writing to <path>` and whether the first write worked.
   */
  startupMarkerSync(pid = process.pid): void {
    const line = `${localIso(new Date())} START --- bot started (pid ${pid})`;
    this.report(`[api-log] writing to ${this.currentPath()}`);
    const failures: string[] = [];
    while (this.targetIndex < this.targets.length) {
      const target = this.targets[this.targetIndex]!;
      try {
        mkdirSync(path.dirname(target.filePath), { recursive: true });
        const before = this.fileSizeSync(target.filePath);
        if (before > 0 && before + Buffer.byteLength(`${line}\n`) > this.maxBytes) this.rotateSync(target);
        appendFileSync(target.filePath, `${line}\n`, "utf8");
        this.size = this.fileSizeSync(target.filePath);
        this.retryRounds = 0;
        this.firstWriteReported = true;
        if (failures.length > 0) this.report(`[api-log] switched to ${target.filePath}`);
        this.report(`[api-log] first write ok: ${target.filePath}`);
        return;
      } catch (error) {
        failures.push(`${target.filePath}: ${errorText(error)}`);
        this.reportWriteError(error, target, true);
        this.targetIndex += 1;
      }
    }
    // Nothing worked. Keep queueing; later flushes retry, starting from the first location.
    this.targetIndex = 0;
    this.queue.unshift(line);
    this.report("[api-log] could not write the startup marker anywhere; will keep retrying");
    this.scheduleRetry();
  }

  private fileSizeSync(filePath: string): number {
    try {
      return statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  private rotateSync(target: LogTarget): void {
    try {
      try { unlinkSync(target.rotatedPath); } catch { /* none */ }
      renameSync(target.filePath, target.rotatedPath);
      this.size = 0;
    } catch {
      // keep appending to the current file
    }
  }

  record(entry: ApiLogEntry): void {
    try {
      const at = entry.at ?? new Date();
      this.totals[entry.type] += 1;
      const total = this.totals.REST + this.totals.GATEWAY + this.totals["VOICE-GW"];
      const nowMs = at.getTime();
      this.recent.push(nowMs);
      while (this.recent.length > 0 && this.recent[0]! <= nowMs - 60_000) this.recent.shift();
      const limited = entry.status === 429;
      if (limited) this.rateLimited.count += 1;
      const status = entry.status === null ? "-" : String(entry.status);
      const duration = entry.durationMs === null ? "-" : `${Math.round(entry.durationMs)}ms`;
      const note = entry.note ? ` ${entry.note}` : "";
      const flag = limited ? " *** 429 RATE LIMITED ***" : "";
      const line =
        `${localIso(at)} ${entry.type.padEnd(8)} ${entry.method} ${entry.target} -> ${status} ${duration}` +
        `${note} | total=${total} (REST ${this.totals.REST}, GATEWAY ${this.totals.GATEWAY}, VOICE-GW ${this.totals["VOICE-GW"]})` +
        ` last60s=${this.recent.length}${this.rateLimited.count > 0 ? ` 429s=${this.rateLimited.count}` : ""}${flag}`;
      this.enqueue(redactApiText(line, this.options.secrets ?? []));
    } catch {
      // logging must never break the bot
    }
  }

  private enqueue(line: string): void {
    if (this.queue.length >= MAX_QUEUED_LINES) {
      this.dropped += 1;
      return;
    }
    if (this.dropped > 0) {
      this.queue.push(`${localIso(new Date())} NOTE --- ${this.dropped} log lines dropped (disk too slow)`);
      this.dropped = 0;
    }
    this.queue.push(line);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.options.flushMs ?? 500);
      this.timer.unref?.();
    }
  }

  /** Appends queued lines. Safe to call any time; writes are serialized. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writing = this.writing.then(() => this.writeQueued()).catch(() => undefined);
    return this.writing;
  }

  private reportWriteError(error: unknown, target: LogTarget, force = false): void {
    const now = Date.now();
    const gap = this.options.errorReportMs ?? 60_000;
    if (!force && now - this.lastErrorReportAt < gap) {
      this.suppressedErrors += 1;
      return;
    }
    const more = this.suppressedErrors > 0 ? ` (${this.suppressedErrors} more since the last message)` : "";
    this.suppressedErrors = 0;
    this.lastErrorReportAt = now;
    this.report(`[api-log] write failed: ${errorText(error)} (${target.filePath})${more}`);
  }

  private noteFirstWrite(target: LogTarget): void {
    if (this.firstWriteReported) return;
    this.firstWriteReported = true;
    this.report(`[api-log] first write ok: ${target.filePath}`);
  }

  private async writeQueued(): Promise<void> {
    if (this.queue.length === 0) return;
    const lines = this.queue;
    this.queue = [];
    const text = `${lines.join("\n")}\n`;
    const bytes = Buffer.byteLength(text);
    // Try the current location, then each later fallback. Earlier locations are not retried
    // until the process restarts, so the log doesn't jump back and forth.
    while (this.targetIndex < this.targets.length) {
      const target = this.targets[this.targetIndex]!;
      try {
        await mkdir(path.dirname(target.filePath), { recursive: true });
        if (this.size === null) {
          this.size = await stat(target.filePath).then((s) => s.size).catch(() => 0);
        }
        if (this.size > 0 && this.size + bytes > this.maxBytes) {
          await unlink(target.rotatedPath).catch(() => undefined);
          await rename(target.filePath, target.rotatedPath).catch(() => undefined);
          this.size = 0;
        }
        await appendFile(target.filePath, text, "utf8");
        this.size += bytes;
        this.retryRounds = 0;
        this.noteFirstWrite(target);
        return;
      } catch (error) {
        this.reportWriteError(error, target);
        this.targetIndex += 1;
        this.size = null;
        if (this.targetIndex < this.targets.length) {
          this.report(`[api-log] switched to ${this.targets[this.targetIndex]!.filePath}`);
        }
      }
    }
    // Every location failed. Keep the lines for the next flush, which starts over from the
    // first location, unless the queue is already full.
    if (this.queue.length + lines.length <= MAX_QUEUED_LINES) this.queue = [...lines, ...this.queue];
    this.targetIndex = 0;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.timer) return;
    // Doubles after each failed round, up to 5 minutes, so a folder that can't be written
    // doesn't retry every few seconds forever.
    const base = Math.max(1000, this.options.flushMs ?? 500) * 10;
    const delay = Math.min(base * 2 ** this.retryRounds, 5 * 60_000);
    this.retryRounds += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    this.timer.unref?.();
  }

  /** Best effort at exit: synchronous append of whatever is queued, trying fallbacks. */
  flushSyncOnExit(): void {
    if (this.queue.length === 0) return;
    const text = `${this.queue.join("\n")}\n`;
    this.queue = [];
    for (let index = this.targetIndex; index < this.targets.length; index += 1) {
      const target = this.targets[index]!;
      try {
        mkdirSync(path.dirname(target.filePath), { recursive: true });
        appendFileSync(target.filePath, text, "utf8");
        return;
      } catch {
        // try the next location
      }
    }
  }
}
