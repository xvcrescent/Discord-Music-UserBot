import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

export interface CaptureOptions {
  /** Windows: soloist-capture.exe (built by setup.ps1 from native/SoloistCapture.cs). Linux: parec. */
  binary: string;
  /** Builds the helper's arguments. Defaults to the Windows helper's `--pid` form. */
  args?: (pid: number) => string[];
  /** Environment for the helper (Linux: points parec at the bot's private PulseAudio server). */
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  spawnImpl?: typeof spawn;
  restartMs?: number;
}

export function captureArgs(pid: number): string[] {
  return ["--pid", String(pid), "--rate", "48000", "--channels", "2"];
}

/**
 * Captures audio as 16-bit, 48 kHz, stereo PCM: one process's output (Windows process
 * loopback) or a virtual sink's monitor (Linux, via parec). Emits "data" (Buffer) and survives helper restarts,
 * so listeners never have to resubscribe.
 */
export class ProcessAudioCapture extends EventEmitter {
  private child: ChildProcess | null = null;
  private targetPid: number | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStartAt = 0;

  constructor(private readonly options: CaptureOptions) {
    super();
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  /** Start capturing `pid`, replacing any capture of another process. */
  follow(pid: number | null): void {
    if (pid === this.targetPid && (this.child || this.restartTimer)) return;
    this.stop();
    this.targetPid = pid;
    if (pid) this.launch();
  }

  stop(): void {
    this.targetPid = null;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // gone
      }
    }
  }

  private launch(): void {
    const pid = this.targetPid;
    if (!pid || this.child) return;
    const run = this.options.spawnImpl ?? spawn;
    let child: ChildProcess;
    try {
      child = run(this.options.binary, (this.options.args ?? captureArgs)(pid), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(this.options.env ? { env: this.options.env } : {}),
      });
    } catch (error) {
      this.options.log?.(`could not start ${this.options.binary}: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.lastStartAt = Date.now();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child === child) this.emit("data", chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => {
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this.options.log?.(line.trim().slice(0, 300));
      }
    });
    child.once("error", (error) => {
      this.options.log?.(`capture helper error: ${error.message}`);
    });
    child.once("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.options.log?.(`capture helper exited with code ${String(code)}`);
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (!this.targetPid || this.restartTimer) return;
    const quickCrash = Date.now() - this.lastStartAt < 10_000;
    const delay = quickCrash ? (this.options.restartMs ?? 5000) : 1000;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
    }, delay);
    this.restartTimer.unref?.();
  }
}
