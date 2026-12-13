import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ProcessAudioCapture, captureArgs } from "../src/soloist/capture.js";
import { SoloistDaemon } from "../src/soloist/daemon.js";
import { parecArgs } from "../src/audio/linuxAudio.js";
import { soloistLocalParts } from "../src/soloist/paths.js";

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter & { setEncoding: () => void }; exitCode: null; kill: ReturnType<typeof vi.fn>; pid: number };
  child.stdout = new EventEmitter();
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  child.exitCode = null;
  child.kill = vi.fn();
  child.pid = 99;
  return child;
}

describe("ProcessAudioCapture on Linux", () => {
  it("runs parec with the sink arguments and the private audio environment, and forwards PCM", () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const env = { PULSE_SERVER: "unix:/r/native" };
    const capture = new ProcessAudioCapture({ binary: "parec", args: () => parecArgs("dmbot"), env, spawnImpl: spawnImpl as never });
    const chunks: Buffer[] = [];
    capture.on("data", (c: Buffer) => chunks.push(c));
    capture.follow(1234);
    const [binary, args, options] = spawnImpl.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(binary).toBe("parec");
    expect(args).toEqual(parecArgs("dmbot"));
    expect(args).not.toContain("--pid");
    expect(options.env).toBe(env);
    child.stdout.emit("data", Buffer.from([1, 2, 3, 4]));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
    capture.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it("restarts parec after it exits while it should be running", () => {
    vi.useFakeTimers();
    try {
      const children = [fakeChild(), fakeChild()];
      const spawnImpl = vi.fn(() => children.shift()!);
      const logs: string[] = [];
      const capture = new ProcessAudioCapture({ binary: "parec", args: () => ["x"], spawnImpl: spawnImpl as never, restartMs: 100, log: (l) => logs.push(l) });
      capture.follow(1);
      const first = spawnImpl.mock.results[0]!.value as ReturnType<typeof fakeChild>;
      first.emit("exit", 1);
      expect(logs.join("\n")).toContain("exited with code 1");
      vi.advanceTimersByTime(200);
      expect(spawnImpl).toHaveBeenCalledTimes(2);
      capture.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Windows helper's arguments and no custom environment by default", () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child);
    const capture = new ProcessAudioCapture({ binary: "soloist-capture.exe", spawnImpl: spawnImpl as never });
    capture.follow(4321);
    const [, args, options] = spawnImpl.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(args).toEqual(captureArgs(4321));
    expect("env" in options).toBe(false);
    capture.stop();
  });
});

describe("Soloist on Linux", () => {
  it("passes the audio environment to Soloist and explains how to refresh an expired build", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const spawnImpl = vi.fn(() => child);
      const spawnSyncImpl = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
      const logs: string[] = [];
      const env = { PULSE_SINK: "dmbot" };
      const daemon = new SoloistDaemon({
        binary: "tools/soloist/soloist",
        deviceName: "Discord Music Bot",
        dataDir: "/tmp/dm-linux-test/data",
        cacheDir: "/tmp/dm-linux-test/cache",
        apiKey: "",
        initialVolume: 100,
        audioDevice: "",
        env,
        expiredHint: "Run scripts/install-soloist.sh.",
        log: (l) => logs.push(l),
        spawnImpl: spawnImpl as never,
        spawnSyncImpl: spawnSyncImpl as never,
      });
      daemon.start();
      const options = (spawnImpl.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2];
      expect(options.env).toBe(env);
      child.emit("exit", 10);
      expect(daemon.expired).toBe(true);
      expect(logs.join("\n")).toContain("expired. Run scripts/install-soloist.sh.");
      daemon.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a suffix-free Soloist file name everywhere except Windows", () => {
    expect(soloistLocalParts("linux")).toEqual(["tools", "soloist", "soloist"]);
    expect(soloistLocalParts("darwin")).toEqual(["tools", "soloist", "soloist"]);
    expect(soloistLocalParts("win32")).toEqual(["tools", "soloist", "soloist.exe"]);
  });
});
