import { EventEmitter } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { LiveAudioBridge, type BridgeDispatcher } from "../src/audio/liveBridge.js";
import { ProcessAudioCapture, captureArgs } from "../src/soloist/capture.js";

class FakeDispatcher extends EventEmitter implements BridgeDispatcher {
  destroyed = false;
  constructor(readonly stream: Readable) {
    super();
  }
  destroy(): void {
    this.destroyed = true;
  }
}

function harness(maxBufferedBytes?: number) {
  const source = new EventEmitter();
  const filters: PassThrough[] = [];
  const dispatchers: FakeDispatcher[] = [];
  const bridge = new LiveAudioBridge({
    subscribe: (listener) => {
      source.on("data", listener);
      return () => source.off("data", listener);
    },
    createFilter: () => {
      const filter = new PassThrough({ highWaterMark: 1 << 20 });
      filters.push(filter);
      return filter;
    },
    play: (stream) => {
      const dispatcher = new FakeDispatcher(stream);
      dispatchers.push(dispatcher);
      return dispatcher;
    },
    maxBufferedBytes,
  });
  const push = (bytes: number) => source.emit("data", Buffer.alloc(bytes, 1));
  return { bridge, filters, dispatchers, push, source };
}

describe("live audio bridge", () => {
  it("throws captured audio away while Spotify is paused", () => {
    const { bridge, filters, push } = harness();
    bridge.setFlowing(false);
    push(4000);
    expect(filters).toHaveLength(0);
    bridge.setFlowing(true);
    push(4000);
    expect(filters[0]!.readableLength).toBe(4000);
  });

  it("opens one dispatcher and closes it when playback stops", () => {
    const { bridge, dispatchers } = harness();
    bridge.setFlowing(true);
    bridge.setFlowing(true);
    expect(dispatchers).toHaveLength(1);
    expect(bridge.isFlowing()).toBe(true);
    bridge.setFlowing(false);
    expect(dispatchers[0]!.destroyed).toBe(true);
    expect(bridge.isFlowing()).toBe(false);
  });

  it("keeps writes frame aligned", () => {
    const { bridge, filters, push } = harness();
    bridge.setFlowing(true);
    push(6);
    expect(filters[0]!.readableLength).toBe(4);
    push(2);
    expect(filters[0]!.readableLength).toBe(8);
  });

  it("drops audio instead of building lag", () => {
    const { bridge, filters, push } = harness(8000);
    bridge.setFlowing(true);
    push(6000);
    push(6000);
    push(6000);
    expect(filters[0]!.readableLength).toBe(12000);
  });

  it("starts a fresh stream after a rejoin only if audio should flow", () => {
    const { bridge, dispatchers } = harness();
    bridge.restart();
    expect(dispatchers).toHaveLength(0);
    bridge.setFlowing(true);
    bridge.restart();
    expect(dispatchers).toHaveLength(2);
    expect(dispatchers[0]!.destroyed).toBe(true);
  });

  it("notices when the voice connection ends the stream", () => {
    const { bridge, dispatchers } = harness();
    bridge.setFlowing(true);
    dispatchers[0]!.emit("finish");
    expect(bridge.isFlowing()).toBe(false);
    bridge.setFlowing(true);
    expect(dispatchers).toHaveLength(2);
  });

  it("unsubscribes on shutdown", () => {
    const { bridge, source } = harness();
    bridge.setFlowing(true);
    expect(source.listenerCount("data")).toBe(1);
    bridge.shutdown();
    expect(source.listenerCount("data")).toBe(0);
  });
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  stdout = new EventEmitter();
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  kill = vi.fn(() => true);
}

describe("process audio capture", () => {
  it("captures 48 kHz stereo from Soloist's pid", () => {
    expect(captureArgs(1234)).toEqual(["--pid", "1234", "--rate", "48000", "--channels", "2"]);
  });

  it("follows a new Soloist pid and keeps one data stream across helper restarts", () => {
    vi.useFakeTimers();
    try {
      const children: FakeChild[] = [];
      const spawnImpl = vi.fn(() => {
        const child = new FakeChild();
        children.push(child);
        return child;
      });
      const capture = new ProcessAudioCapture({ binary: "soloist-capture.exe", spawnImpl: spawnImpl as never, restartMs: 100 });
      const received: number[] = [];
      capture.on("data", (chunk: Buffer) => received.push(chunk.length));
      capture.follow(10);
      capture.follow(10);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      children[0]!.stdout.emit("data", Buffer.alloc(8));
      children[0]!.emit("exit", 6);
      vi.advanceTimersByTime(100);
      expect(spawnImpl).toHaveBeenCalledTimes(2);
      children[1]!.stdout.emit("data", Buffer.alloc(16));
      children[0]!.stdout.emit("data", Buffer.alloc(99));
      expect(received).toEqual([8, 16]);
      capture.follow(20);
      expect(children[1]!.kill).toHaveBeenCalled();
      expect((spawnImpl.mock.calls[2] as unknown as [string, string[]])[1]).toEqual(captureArgs(20));
      capture.stop();
      vi.advanceTimersByTime(10_000);
      expect(spawnImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
