import { describe, expect, it } from "vitest";
import { SoloistClient, type WebSocketLike } from "../src/soloist/client.js";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function setup(url: string | null = "ws://127.0.0.1:9090") {
  const sockets: FakeSocket[] = [];
  let target = url;
  const client = new SoloistClient({
    resolveUrl: () => target,
    createSocket: (address) => {
      const socket = new FakeSocket(address);
      sockets.push(socket);
      return socket;
    },
    reconnectMs: 5,
    commandTimeoutMs: 200,
  });
  return { client, sockets, setUrl: (value: string | null) => (target = value) };
}

describe("Soloist WebSocket client", () => {
  it("refuses commands before it is connected", async () => {
    const { client } = setup(null);
    client.start();
    await expect(client.send({ command: "pause" })).rejects.toThrow(/not running/);
    client.stop();
  });

  it("tracks state from pushed events", () => {
    const { client, sockets } = setup();
    client.start();
    sockets[0]!.open();
    sockets[0]!.push({ type: "auth_state", logged_in: true, is_active: true, device_name: "Bot" });
    sockets[0]!.push({ type: "playback_changed", status: "playing" });
    expect(client.state).toMatchObject({ loggedIn: true, isActive: true, status: "playing", deviceName: "Bot" });
    client.stop();
  });

  it("resolves control commands on command_result and rejects on error", async () => {
    const { client, sockets } = setup();
    client.start();
    const socket = sockets[0]!;
    socket.open();
    const pause = client.send({ command: "pause" });
    const play = client.send({ command: "play", uri: "spotify:track:x" });
    expect(socket.sent).toEqual([
      { type: "command", command: "pause" },
      { type: "command", command: "play", uri: "spotify:track:x" },
    ]);
    socket.push({ type: "error", message: "command requires authentication" });
    socket.push({ type: "command_result", command: "play" });
    await expect(pause).rejects.toThrow("command requires authentication");
    await expect(play).resolves.toEqual({ type: "command_result", command: "play" });
    client.stop();
  });

  it("matches query replies by event type even when broadcasts arrive in between", async () => {
    const { client, sockets } = setup();
    client.start();
    const socket = sockets[0]!;
    socket.open();
    const queue = client.send({ command: "get_queue", limit: 5 });
    socket.push({ type: "volume_changed", volume: 10 });
    socket.push({ type: "queue_changed", previous: [], upcoming: [] });
    await expect(queue).resolves.toMatchObject({ type: "queue_changed" });
    expect(client.state.volume).toBe(10);
    client.stop();
  });

  it("times out a command Soloist never answers", async () => {
    const { client, sockets } = setup();
    client.start();
    sockets[0]!.open();
    await expect(client.send({ command: "skip_next" })).rejects.toThrow(/did not answer skip_next/);
    client.stop();
  });

  it("fails pending commands and reconnects when the socket closes", async () => {
    const { client, sockets } = setup();
    client.start();
    sockets[0]!.open();
    const pending = client.send({ command: "pause" });
    sockets[0]!.close();
    await expect(pending).rejects.toThrow(/closed/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    client.stop();
  });

  it("waits for Soloist's port file before connecting", async () => {
    const harness = setup(null);
    harness.client.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.sockets).toHaveLength(0);
    harness.setUrl("ws://127.0.0.1:5555");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.sockets[0]?.url).toBe("ws://127.0.0.1:5555");
    harness.client.stop();
  });
});
