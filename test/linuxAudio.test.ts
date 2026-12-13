import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SINK_NAME,
  ensureLinuxAudio,
  hasSink,
  linuxAudioEnv,
  normalizeAudioMode,
  normalizeSinkName,
  nullSinkModuleArgs,
  parecArgs,
  pulseDaemonArgs,
  pulseRuntimeDir,
  pulseSocketPath,
  type EnsureAudioOptions,
} from "../src/audio/linuxAudio.js";
import { readConfig } from "../src/config.js";

type Reply = { status?: number | null; stdout?: string; stderr?: string; error?: Error };

function fakeRunner(replies: Record<string, Reply | Reply[]>) {
  const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const impl: NonNullable<EnsureAudioOptions["spawnSyncImpl"]> = (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const key = [command, ...args].slice(0, command === "pactl" ? 3 : 1).join(" ");
    const entry = replies[key] ?? { status: 0, stdout: "" };
    const reply = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]!) : entry;
    return { pid: 1, output: [], signal: null, status: reply.status ?? 0, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "", error: reply.error } as never;
  };
  return { calls, impl };
}

describe("Linux audio settings", () => {
  it("accepts only plain sink names and falls back to dmbot", () => {
    expect(normalizeSinkName("my-sink_1.2")).toBe("my-sink_1.2");
    expect(normalizeSinkName("")).toBe(DEFAULT_SINK_NAME);
    expect(normalizeSinkName(undefined)).toBe(DEFAULT_SINK_NAME);
    expect(normalizeSinkName("bad name; rm -rf")).toBe(DEFAULT_SINK_NAME);
    expect(normalizeSinkName("x".repeat(41))).toBe(DEFAULT_SINK_NAME);
  });

  it("defaults to managed mode and only switches on 'system'", () => {
    expect(normalizeAudioMode(undefined)).toBe("managed");
    expect(normalizeAudioMode("SYSTEM")).toBe("system");
    expect(normalizeAudioMode("whatever")).toBe("managed");
  });

  it("reads the Linux settings from .env", () => {
    const defaults = readConfig({});
    expect(defaults.linuxAudioMode).toBe("managed");
    expect(defaults.linuxAudioSink).toBe("dmbot");
    const custom = readConfig({ LINUX_AUDIO: "system", LINUX_AUDIO_SINK: "botsink" });
    expect(custom.linuxAudioMode).toBe("system");
    expect(custom.linuxAudioSink).toBe("botsink");
  });

  it("keeps the PulseAudio socket inside data/pulse unless the path is too long for a unix socket", () => {
    expect(pulseRuntimeDir("/home/dmbot/bot", 1000, "/tmp")).toBe("/home/dmbot/bot/data/pulse");
    const long = "/home/" + "a".repeat(120) + "/bot";
    expect(pulseRuntimeDir(long, 1000, "/tmp")).toBe("/tmp/dmbot-pulse-1000");
    expect(pulseSocketPath("/x")).toBe("/x/native");
  });
});

describe("Linux audio environment and arguments", () => {
  it("points everything at the private server and keeps it off the desktop session bus", () => {
    const env = linuxAudioEnv({
      mode: "managed",
      runtimeDir: "/r",
      sink: "dmbot",
      base: { PATH: "/usr/bin", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x", XDG_RUNTIME_DIR: "/run/user/1", PULSE_SERVER: "elsewhere" },
    });
    expect(env.PULSE_SERVER).toBe("unix:/r/native");
    expect(env.PULSE_SINK).toBe("dmbot");
    expect(env.PULSE_RUNTIME_PATH).toBe("/r");
    expect(env.PIPEWIRE_RUNTIME_DIR).toBe("/r");
    expect(env.XDG_RUNTIME_DIR).toBe("/r");
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  it("only picks the sink when using a server you already run", () => {
    const env = linuxAudioEnv({ mode: "system", runtimeDir: "/r", sink: "dmbot", base: { PULSE_SERVER: "mine", XDG_RUNTIME_DIR: "/run/user/1" } });
    expect(env.PULSE_SINK).toBe("dmbot");
    expect(env.PULSE_SERVER).toBe("mine");
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1");
    expect(env.PIPEWIRE_RUNTIME_DIR).toBeUndefined();
  });

  it("does not modify the environment it was given", () => {
    const base = { A: "1", DBUS_SESSION_BUS_ADDRESS: "x" };
    linuxAudioEnv({ mode: "managed", runtimeDir: "/r", sink: "s", base });
    expect(base).toEqual({ A: "1", DBUS_SESSION_BUS_ADDRESS: "x" });
  });

  it("starts PulseAudio without hardware probing, with one socket and one null sink", () => {
    const args = pulseDaemonArgs({ runtimeDir: "/r", sink: "dmbot" });
    expect(args).toContain("-n");
    expect(args).toContain("--daemonize=yes");
    expect(args).toContain("--exit-idle-time=-1");
    expect(args).toContain("--log-target=file:/r/pulseaudio.log");
    expect(args).toContain("module-native-protocol-unix socket=/r/native auth-anonymous=1");
    expect(args).toContain(nullSinkModuleArgs("dmbot"));
    expect(nullSinkModuleArgs("dmbot")).toBe("module-null-sink sink_name=dmbot rate=48000 channels=2 channel_map=front-left,front-right");
  });

  it("records the sink monitor as raw s16le 48 kHz stereo", () => {
    const args = parecArgs("dmbot");
    expect(args.slice(0, 2)).toEqual(["--device", "dmbot.monitor"]);
    expect(args).toEqual(expect.arrayContaining(["--format=s16le", "--rate=48000", "--channels=2", "--raw"]));
  });

  it("finds a sink by name in pactl's short list", () => {
    const list = "0\tdmbot\tmodule-null-sink.c\ts16le 2ch 48000Hz\tIDLE\n1\tother\tm\tx\tRUNNING\n";
    expect(hasSink(list, "dmbot")).toBe(true);
    expect(hasSink(list, "dm")).toBe(false);
    expect(hasSink("", "dmbot")).toBe(false);
  });
});

describe("ensureLinuxAudio", () => {
  const base = { mode: "managed" as const, runtimeDir: "/r", sink: "dmbot", env: { PATH: "/usr/bin" }, mkdirImpl: vi.fn() };

  it("does nothing when the server and the sink are already there", () => {
    const { impl, calls } = fakeRunner({ "pactl list short": { stdout: "0\tdmbot\tx\ty\tIDLE\n" } });
    const result = ensureLinuxAudio({ ...base, spawnSyncImpl: impl });
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.command)).toEqual(["pactl", "pactl"]);
    expect(base.mkdirImpl).toHaveBeenCalledWith("/r");
  });

  it("starts PulseAudio when nothing answers, then confirms the sink", () => {
    const { impl, calls } = fakeRunner({
      "pactl info": [{ status: 1 }, { status: 0 }],
      "pactl list short": { stdout: "0\tdmbot\tx\ty\tIDLE\n" },
    });
    const result = ensureLinuxAudio({ ...base, spawnSyncImpl: impl });
    expect(result).toEqual({ ok: true, message: 'started pulseaudio; virtual output "dmbot" is ready' });
    const daemon = calls.find((c) => c.command === "pulseaudio")!;
    expect(daemon.args).toEqual(pulseDaemonArgs({ runtimeDir: "/r", sink: "dmbot" }));
    expect(daemon.env.PULSE_RUNTIME_PATH).toBe("/r");
  });

  it("creates the sink on a server that does not have it", () => {
    const { impl, calls } = fakeRunner({ "pactl list short": { stdout: "0\tother\tx\ty\tIDLE\n" } });
    const result = ensureLinuxAudio({ ...base, spawnSyncImpl: impl });
    expect(result.ok).toBe(true);
    const load = calls.find((c) => c.args[0] === "load-module")!;
    expect(load.args).toEqual(["load-module", "module-null-sink", "sink_name=dmbot", "rate=48000", "channels=2", "channel_map=front-left,front-right"]);
  });

  it("reports a missing pactl or pulseaudio with the package to install", () => {
    const enoent = Object.assign(new Error("spawn"), { code: "ENOENT" });
    const noPactl = ensureLinuxAudio({ ...base, spawnSyncImpl: fakeRunner({ "pactl info": { status: null, error: enoent } }).impl });
    expect(noPactl.ok).toBe(false);
    expect(noPactl.message).toContain("pulseaudio-utils");
    const noPulse = ensureLinuxAudio({
      ...base,
      spawnSyncImpl: fakeRunner({ "pactl info": { status: 1 }, pulseaudio: { status: null, error: enoent } }).impl,
    });
    expect(noPulse.ok).toBe(false);
    expect(noPulse.message).toContain("apt install pulseaudio");
  });

  it("reports a PulseAudio that fails to start, without trusting its output", () => {
    const { impl } = fakeRunner({ "pactl info": { status: 1 }, pulseaudio: { status: 1, stderr: "E: boom" } });
    const result = ensureLinuxAudio({ ...base, spawnSyncImpl: impl });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("exited with code 1");
    expect(result.message).toContain("/r/pulseaudio.log");
  });

  it("never starts a server in system mode", () => {
    const { impl, calls } = fakeRunner({ "pactl info": { status: 1 } });
    const result = ensureLinuxAudio({ ...base, mode: "system", spawnSyncImpl: impl });
    expect(result.ok).toBe(false);
    expect(calls.some((c) => c.command === "pulseaudio")).toBe(false);
  });

  it("fails clearly when the sink cannot be created", () => {
    const { impl } = fakeRunner({ "pactl list short": { stdout: "" }, "pactl load-module module-null-sink": { status: 1 } });
    const result = ensureLinuxAudio({ ...base, spawnSyncImpl: impl });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('"dmbot"');
  });
});
