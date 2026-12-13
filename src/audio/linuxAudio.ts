import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Headless Linux audio. A VPS has no sound card and no desktop session, so the bot runs its own
 * private PulseAudio server with one virtual (null) output. Spotify Soloist plays into that
 * output, and the bot records the output's monitor (what Soloist played) as raw PCM.
 *
 *   Soloist --plays--> [dmbot null sink] --monitor--> parec --> equalizer --> Discord voice
 *
 * Nothing here touches a real audio device, so it works the same on a 1 GB VPS and on a laptop.
 */

export const DEFAULT_SINK_NAME = "dmbot";

/** Unix socket paths are limited to about 107 bytes. */
const MAX_SOCKET_PATH = 100;

export type LinuxAudioMode = "managed" | "system";

/** The sink name is used in shell-free argument lists and module arguments, so keep it plain. */
export function normalizeSinkName(value: string | undefined): string {
  const name = value?.trim() ?? "";
  return /^[A-Za-z0-9_.-]{1,40}$/.test(name) ? name : DEFAULT_SINK_NAME;
}

export function normalizeAudioMode(value: string | undefined): LinuxAudioMode {
  return value?.trim().toLowerCase() === "system" ? "system" : "managed";
}

/**
 * Where the private PulseAudio server keeps its socket. Defaults to data/pulse inside the bot
 * folder, or a per-user folder under the temp directory when that path would be too long.
 */
export function pulseRuntimeDir(rootDir: string, uid: number = os.userInfo().uid, tmpDir: string = os.tmpdir()): string {
  const preferred = path.join(rootDir, "data", "pulse");
  if (path.join(preferred, "native").length <= MAX_SOCKET_PATH) return preferred;
  return path.join(tmpDir, `dmbot-pulse-${uid}`);
}

export function pulseSocketPath(runtimeDir: string): string {
  return path.join(runtimeDir, "native");
}

/**
 * Environment that points Soloist, parec and pactl at the private server. In "system" mode
 * (an audio server you already run) only the sink choice is set.
 */
export function linuxAudioEnv(options: {
  mode: LinuxAudioMode;
  runtimeDir: string;
  sink: string;
  base?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.base ?? process.env) };
  env.PULSE_SINK = options.sink;
  if (options.mode === "managed") {
    env.PULSE_SERVER = `unix:${pulseSocketPath(options.runtimeDir)}`;
    env.PULSE_RUNTIME_PATH = options.runtimeDir;
    // Soloist tries PipeWire first. Point it at a folder with no PipeWire socket so it falls
    // back to the PulseAudio server above, even on a machine that also runs PipeWire.
    env.PIPEWIRE_RUNTIME_DIR = options.runtimeDir;
    // Stay off the desktop session bus: a private server must not fight another PulseAudio
    // (or PipeWire's pulse layer) for the org.PulseAudio1 name.
    delete env.DBUS_SESSION_BUS_ADDRESS;
    env.XDG_RUNTIME_DIR = options.runtimeDir;
  }
  return env;
}

/** Arguments for the private PulseAudio daemon: no hardware probing, one socket, one null sink. */
export function pulseDaemonArgs(options: { runtimeDir: string; sink: string }): string[] {
  return [
    "-n",
    "--daemonize=yes",
    "--exit-idle-time=-1",
    "--use-pid-file=no",
    "--disallow-exit",
    `--log-target=file:${path.join(options.runtimeDir, "pulseaudio.log")}`,
    "-L",
    `module-native-protocol-unix socket=${pulseSocketPath(options.runtimeDir)} auth-anonymous=1`,
    "-L",
    nullSinkModuleArgs(options.sink),
  ];
}

export function nullSinkModuleArgs(sink: string): string {
  return `module-null-sink sink_name=${sink} rate=48000 channels=2 channel_map=front-left,front-right`;
}

/** parec arguments: raw s16le, 48 kHz, stereo from the sink's monitor, which is the format the bridge expects. */
export function parecArgs(sink: string): string[] {
  return [
    "--device",
    `${sink}.monitor`,
    "--format=s16le",
    "--rate=48000",
    "--channels=2",
    "--raw",
    "--latency-msec=20",
    "--client-name=dmbot-capture",
  ];
}

export function hasSink(shortSinkList: string, sink: string): boolean {
  return shortSinkList
    .split(/\r?\n/)
    .some((line) => line.trim().split(/\s+/)[1] === sink);
}

export interface EnsureAudioResult {
  ok: boolean;
  /** One human-readable line for bot.log. */
  message: string;
}

export interface EnsureAudioOptions {
  mode: LinuxAudioMode;
  runtimeDir: string;
  sink: string;
  env?: NodeJS.ProcessEnv;
  spawnSyncImpl?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; encoding: "utf8"; timeout: number }) => SpawnSyncReturns<string>;
  mkdirImpl?: (dir: string) => void;
}

/**
 * Makes sure an audio server is running and the virtual output exists. Safe to call on every
 * start: it only starts or loads what is missing.
 */
export function ensureLinuxAudio(options: EnsureAudioOptions): EnsureAudioResult {
  const run = options.spawnSyncImpl ?? ((command, args, opts) => spawnSync(command, args, opts));
  const mkdir = options.mkdirImpl ?? ((dir: string) => void mkdirSync(dir, { recursive: true, mode: 0o700 }));
  const env = linuxAudioEnv({ mode: options.mode, runtimeDir: options.runtimeDir, sink: options.sink, base: options.env });
  const call = (command: string, args: string[], timeout = 15_000) =>
    run(command, args, { env, encoding: "utf8", timeout });

  if (options.mode === "managed") {
    try {
      mkdir(options.runtimeDir);
    } catch (error) {
      return { ok: false, message: `could not create ${options.runtimeDir}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  let info = call("pactl", ["info"]);
  if (info.error && (info.error as NodeJS.ErrnoException).code === "ENOENT") {
    return { ok: false, message: "pactl was not found. Install it with: sudo apt install pulseaudio-utils" };
  }
  let started = false;
  if (info.status !== 0) {
    if (options.mode === "system") {
      return { ok: false, message: "No PulseAudio or PipeWire server answered. Start one, or remove LINUX_AUDIO=system to let the bot run its own." };
    }
    const daemon = call("pulseaudio", pulseDaemonArgs({ runtimeDir: options.runtimeDir, sink: options.sink }), 30_000);
    if (daemon.error) {
      const missing = (daemon.error as NodeJS.ErrnoException).code === "ENOENT";
      return {
        ok: false,
        message: missing ? "pulseaudio was not found. Install it with: sudo apt install pulseaudio" : `could not start pulseaudio: ${daemon.error.message}`,
      };
    }
    if (daemon.status !== 0) {
      const detail = `${daemon.stderr ?? ""} ${daemon.stdout ?? ""}`.trim().replace(/\s+/g, " ").slice(0, 200);
      return { ok: false, message: `pulseaudio exited with code ${String(daemon.status)}. ${detail} (see ${path.join(options.runtimeDir, "pulseaudio.log")})` };
    }
    started = true;
    info = call("pactl", ["info"]);
    if (info.status !== 0) return { ok: false, message: "pulseaudio started but pactl cannot reach it" };
  }

  const sinks = call("pactl", ["list", "short", "sinks"]);
  if (sinks.status !== 0) return { ok: false, message: "could not list audio outputs with pactl" };
  if (!hasSink(sinks.stdout ?? "", options.sink)) {
    const load = call("pactl", ["load-module", ...nullSinkModuleArgs(options.sink).split(" ")]);
    if (load.status !== 0) return { ok: false, message: `could not create the virtual output "${options.sink}"` };
    return { ok: true, message: `${started ? "started pulseaudio and " : ""}created virtual output "${options.sink}"` };
  }
  return { ok: true, message: `${started ? "started pulseaudio; " : ""}virtual output "${options.sink}" is ready` };
}
