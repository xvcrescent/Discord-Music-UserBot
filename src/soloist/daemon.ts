import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.js";

export interface SoloistDaemonOptions {
  binary: string;
  deviceName: string;
  dataDir: string;
  cacheDir: string;
  /** Spotify Soloist API key (spak_…). Saved into the data dir with `setup-api-key`, never put on a command line. */
  apiKey: string;
  initialVolume: number;
  /** Optional output for `--audio-device`: a WASAPI endpoint ID (Windows) or a PipeWire node name (Linux). */
  audioDevice: string;
  /** Environment for Soloist (Linux: selects the bot's virtual output). Defaults to the bot's own. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the closing advice in the log line written when this Soloist build has expired. */
  expiredHint?: string;
  log?: (line: string) => void;
  spawnImpl?: typeof spawn;
  spawnSyncImpl?: typeof spawnSync;
}

/** Exit code Soloist uses when its 90-day build has expired. */
export const SOLOIST_EXPIRED_EXIT = 10;

export function soloistArgs(options: Pick<SoloistDaemonOptions, "deviceName" | "dataDir" | "cacheDir" | "initialVolume" | "audioDevice">): string[] {
  const args = [
    "--device-name",
    options.deviceName,
    "--data-dir",
    options.dataDir,
    "--cache-dir",
    options.cacheDir,
    // Loopback only. The WebSocket API has no authentication, so it must never listen on the network.
    "--ws",
    "127.0.0.1:0",
    "--initial-volume",
    String(Math.max(0, Math.min(100, Math.round(options.initialVolume)))),
  ];
  if (options.audioDevice.trim()) args.push("--audio-device", options.audioDevice.trim());
  return args;
}

const ANSI = /\u001b\[[0-9;]*m/g;
const INTERESTING =
  /\b[WE] \[|expire|waiting for login|ready, device_name|logged in|login|session|websocket server|api key|audio device|wasapi|failed|error/i;

/**
 * Soloist's stdout is very chatty. Keep warnings, errors, and the handful of lines that
 * matter to a user (login, expiry, audio device). Secrets are redacted either way.
 */
export function filterSoloistLine(raw: string, secrets: readonly string[]): string | null {
  const line = raw.replace(ANSI, "").trim();
  if (!line) return null;
  if (!INTERESTING.test(line)) return null;
  // "Unable to open settings file" is normal on a fresh cache.
  if (/Unable to open settings file/i.test(line)) return null;
  return redactSecrets(line, secrets).slice(0, 400);
}

export function readWsUrl(dataDir: string): string | null {
  const portFile = path.join(dataDir, "ws.port");
  if (!existsSync(portFile)) return null;
  try {
    const port = Number(readFileSync(portFile, "utf8").trim());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    let host = "127.0.0.1";
    const addrFile = path.join(dataDir, "ws.addr");
    if (existsSync(addrFile)) {
      const addr = readFileSync(addrFile, "utf8").trim();
      // Only ever talk to a loopback address.
      if (addr === "127.0.0.1" || addr === "::1" || addr === "localhost") host = addr === "::1" ? "[::1]" : addr;
    }
    return `ws://${host}:${port}`;
  } catch {
    return null;
  }
}

export function restartDelayMs(consecutiveFailures: number): number {
  return Math.min(60_000, 3000 * 2 ** Math.max(0, consecutiveFailures - 1));
}

/**
 * Runs Spotify Soloist as a child process and keeps it running.
 * Emits "started" (pid) and "exited" (code).
 */
export class SoloistDaemon extends EventEmitter {
  private child: ChildProcess | null = null;
  private stopping = false;
  private failures = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAt = 0;
  expired = false;

  constructor(private readonly options: SoloistDaemonOptions) {
    super();
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  wsUrl(): string | null {
    if (!this.child) return null;
    return readWsUrl(this.options.dataDir);
  }

  start(): void {
    this.stopping = false;
    mkdirSync(this.options.dataDir, { recursive: true });
    mkdirSync(this.options.cacheDir, { recursive: true });
    if (this.options.apiKey) this.saveApiKey();
    this.launch();
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }

  private secrets(): string[] {
    return this.options.apiKey ? [this.options.apiKey] : [];
  }

  private log(line: string): void {
    this.options.log?.(redactSecrets(line, this.secrets()));
  }

  /** `soloist setup-api-key` reads the key from stdin and stores it in the data dir. */
  private saveApiKey(): void {
    const run = this.options.spawnSyncImpl ?? spawnSync;
    const result = run(this.options.binary, ["setup-api-key", "--data-dir", this.options.dataDir], {
      input: `${this.options.apiKey}\n`,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    if (result.error) {
      this.log(`could not run ${this.options.binary}: ${result.error.message}`);
      return;
    }
    if (result.status !== 0) {
      const detail = `${result.stderr ?? ""} ${result.stdout ?? ""}`.replace(ANSI, "").trim().slice(0, 300);
      this.log(`saving the API key failed (exit ${String(result.status)}): ${detail}`);
      if (result.status === SOLOIST_EXPIRED_EXIT) this.expired = true;
      return;
    }
    this.log("API key saved to the Soloist data folder");
  }

  private launch(): void {
    if (this.stopping || this.child) return;
    // A stale port file from a crash would point the client at a dead port.
    for (const name of ["ws.port", "ws.addr"]) {
      try {
        unlinkSync(path.join(this.options.dataDir, name));
      } catch {
        // not there
      }
    }
    const run = this.options.spawnImpl ?? spawn;
    let child: ChildProcess;
    try {
      child = run(this.options.binary, soloistArgs(this.options), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(this.options.env ? { env: this.options.env } : {}),
      });
    } catch (error) {
      this.log(`could not start ${this.options.binary}: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.startedAt = Date.now();
    const forward = (chunk: Buffer | string) => {
      for (const raw of chunk.toString().split(/\r?\n/)) {
        const line = filterSoloistLine(raw, this.secrets());
        if (line) this.options.log?.(line);
      }
    };
    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.once("error", (error) => {
      this.log(`process error: ${error.message}`);
    });
    child.once("spawn", () => {
      this.log(`started (pid ${String(child.pid)})`);
      this.emit("started", child.pid);
    });
    child.once("exit", (code) => {
      if (this.child === child) this.child = null;
      this.emit("exited", code);
      if (this.stopping) return;
      if (code === SOLOIST_EXPIRED_EXIT) {
        this.expired = true;
        this.log(
          `this Spotify Soloist build has expired. ${this.options.expiredHint ?? "Run setup.bat to download the newest build, then start the bot again."}`,
        );
        return;
      }
      if (Date.now() - this.startedAt > 120_000) this.failures = 0;
      this.failures += 1;
      this.log(`exited with code ${String(code)}; restarting in ${Math.round(restartDelayMs(this.failures) / 1000)}s`);
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
    }, restartDelayMs(Math.max(1, this.failures)));
    this.restartTimer.unref?.();
  }
}
