import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SOLOIST_EXPIRED_EXIT,
  SoloistDaemon,
  filterSoloistLine,
  readWsUrl,
  restartDelayMs,
  soloistArgs,
} from "../src/soloist/daemon.js";
import { resolveToolPath } from "../src/soloist/paths.js";

const KEY = "spak_TestOnlyNotARealKey123456";

describe("Soloist command line", () => {
  it("binds the WebSocket API to loopback and never puts the API key on the command line", () => {
    const args = soloistArgs({ deviceName: "Discord Music Bot", dataDir: "D", cacheDir: "C", initialVolume: 100, audioDevice: "" });
    expect(args).toEqual([
      "--device-name", "Discord Music Bot", "--data-dir", "D", "--cache-dir", "C", "--ws", "127.0.0.1:0", "--initial-volume", "100",
    ]);
    expect(args.join(" ")).not.toContain("--api-key");
    expect(args).not.toContain(KEY);
  });

  it("adds --audio-device only when one is set and clamps the volume", () => {
    const args = soloistArgs({ deviceName: "x", dataDir: "D", cacheDir: "C", initialVolume: 250, audioDevice: " {0.0.0}.{id} " });
    expect(args.slice(-4)).toEqual(["--initial-volume", "100", "--audio-device", "{0.0.0}.{id}"]);
  });
});

describe("Soloist log filter", () => {
  it("keeps login, expiry, and error lines and drops the chatter", () => {
    expect(filterSoloistLine("\u001b[0m15:03:07.169 I [f:485 ] waiting for login — connect to \"Bot\" from your Spotify app", [])).toContain("waiting for login");
    expect(filterSoloistLine("15:03:07.160 I [f:128 ] client expires in 89 days", [])).toContain("expires in 89 days");
    expect(filterSoloistLine("15:03:07.161 I [f:28 ] http_configuration.curlopt_verbose: false", [])).toBeNull();
    expect(filterSoloistLine("15:03:07.166 E [f:47 ] Unable to open settings file for reading: x", [])).toBeNull();
    expect(filterSoloistLine("   ", [])).toBeNull();
  });

  it("redacts the API key from anything it forwards", () => {
    const line = filterSoloistLine(`E [f:1] login failed for key ${KEY}`, [KEY]);
    expect(line).not.toContain(KEY);
    expect(line).toContain("[redacted]");
  });
});

describe("Soloist endpoint discovery", () => {
  it("reads ws.port and only trusts loopback addresses", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "soloist-ws-"));
    expect(readWsUrl(dir)).toBeNull();
    writeFileSync(path.join(dir, "ws.port"), "46681\n");
    expect(readWsUrl(dir)).toBe("ws://127.0.0.1:46681");
    writeFileSync(path.join(dir, "ws.addr"), "0.0.0.0");
    expect(readWsUrl(dir)).toBe("ws://127.0.0.1:46681");
    writeFileSync(path.join(dir, "ws.port"), "not a port");
    expect(readWsUrl(dir)).toBeNull();
  });

  it("backs off restarts up to a minute", () => {
    expect(restartDelayMs(1)).toBe(3000);
    expect(restartDelayMs(2)).toBe(6000);
    expect(restartDelayMs(10)).toBe(60_000);
  });
});

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => true);
}

describe("Soloist daemon", () => {
  function make(overrides: { spawnSyncStatus?: number } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "soloist-daemon-"));
    const children: FakeChild[] = [];
    const spawnImpl = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    const spawnSyncImpl = vi.fn(() => ({ status: overrides.spawnSyncStatus ?? 0, stdout: "API key saved.", stderr: "", error: undefined }));
    const logs: string[] = [];
    const daemon = new SoloistDaemon({
      binary: "soloist.exe",
      deviceName: "Bot",
      dataDir: path.join(dir, "data"),
      cacheDir: path.join(dir, "cache"),
      apiKey: KEY,
      initialVolume: 100,
      audioDevice: "",
      log: (line) => logs.push(line),
      spawnImpl: spawnImpl as never,
      spawnSyncImpl: spawnSyncImpl as never,
    });
    return { daemon, children, spawnImpl, spawnSyncImpl, logs };
  }

  it("saves the key through stdin with setup-api-key, then starts without it", async () => {
    const { daemon, spawnImpl, spawnSyncImpl, children, logs } = make();
    const started = new Promise((resolve) => daemon.once("started", resolve));
    daemon.start();
    await started;
    const [binary, args, options] = spawnSyncImpl.mock.calls[0] as unknown as [string, string[], { input: string }];
    expect(binary).toBe("soloist.exe");
    expect(args[0]).toBe("setup-api-key");
    expect(args).not.toContain(KEY);
    expect(options.input.trim()).toBe(KEY);
    const launchArgs = (spawnImpl.mock.calls[0] as unknown as [string, string[]])[1];
    expect(launchArgs).not.toContain(KEY);
    expect(daemon.pid()).toBe(4242);
    children[0]!.stdout.emit("data", Buffer.from(`E [f:1] bad key ${KEY}\n`));
    expect(logs.join("\n")).not.toContain(KEY);
    daemon.stop();
    expect(children[0]!.kill).toHaveBeenCalled();
  });

  it("stops retrying when the build has expired", async () => {
    vi.useFakeTimers();
    try {
      const { daemon, children, spawnImpl, logs } = make();
      daemon.start();
      children[0]!.emit("exit", SOLOIST_EXPIRED_EXIT);
      vi.advanceTimersByTime(120_000);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      expect(daemon.expired).toBe(true);
      expect(logs.join("\n")).toMatch(/expired.*setup\.bat/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts after a crash", async () => {
    vi.useFakeTimers();
    try {
      const { daemon, children, spawnImpl } = make();
      daemon.start();
      children[0]!.emit("exit", 1);
      vi.advanceTimersByTime(3000);
      expect(spawnImpl).toHaveBeenCalledTimes(2);
      daemon.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tool paths", () => {
  it("prefers .env, then tools\\, then PATH", () => {
    expect(resolveToolPath("bin/soloist", "/root", ["tools", "soloist.exe"], "soloist")).toBe(path.join("/root", "bin", "soloist"));
    expect(resolveToolPath("", "/root", ["tools", "soloist", "soloist.exe"], "soloist", () => true)).toBe(path.join("/root", "tools", "soloist", "soloist.exe"));
    expect(resolveToolPath("", "/root", ["tools", "soloist", "soloist.exe"], "soloist", () => false)).toBe("soloist");
    expect(resolveToolPath("/opt/soloist", "/root", ["tools"], "soloist")).toBe("/opt/soloist");
  });
});
