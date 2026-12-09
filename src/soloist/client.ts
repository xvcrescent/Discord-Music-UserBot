import { EventEmitter } from "node:events";
import {
  INITIAL_SOLOIST_STATE,
  QUERY_REPLY,
  encodeCommand,
  parseEvent,
  reduceState,
  type SoloistCommand,
  type SoloistEvent,
  type SoloistState,
} from "./protocol.js";

/** The subset of the WHATWG WebSocket (global in Node 22+) this client uses. */
export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface SoloistClientOptions {
  /** Returns the ws:// URL of the running Soloist, or null when it is not up yet. */
  resolveUrl: () => string | null;
  createSocket?: WebSocketFactory;
  commandTimeoutMs?: number;
  reconnectMs?: number;
  log?: (line: string) => void;
}

interface PendingCommand {
  command: string;
  reply: string;
  resolve: (event: SoloistEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const OPEN = 1;

/**
 * Keeps one connection to Soloist's local WebSocket API, mirrors its playback state,
 * and sends commands. Replies are matched in order: the API answers each client's
 * commands in the order they were sent, with `command_result`, the query event, or `error`.
 */
export class SoloistClient extends EventEmitter {
  private socket: WebSocketLike | null = null;
  private stateValue: SoloistState = { ...INITIAL_SOLOIST_STATE };
  private readonly pending: PendingCommand[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private connected = false;

  constructor(private readonly options: SoloistClientOptions) {
    super();
  }

  get state(): SoloistState {
    return this.stateValue;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.close();
    this.socket = null;
    this.connected = false;
    this.failPending(new Error("Soloist connection closed"));
  }

  /** Drop the current socket and connect again (for example after Soloist restarted on a new port). */
  reconnectNow(): void {
    this.socket?.close();
    this.socket = null;
    this.connected = false;
    this.failPending(new Error("Soloist connection closed"));
    if (!this.stopped) this.connect();
  }

  /** Send a command and wait for its reply. Rejects with Soloist's error message. */
  send(command: SoloistCommand): Promise<SoloistEvent> {
    const socket = this.socket;
    if (!socket || !this.connected || socket.readyState !== OPEN) {
      return Promise.reject(new Error("Spotify Soloist is not running yet."));
    }
    const reply = QUERY_REPLY[command.command] ?? "command_result";
    return new Promise<SoloistEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.pending.findIndex((item) => item.timer === timer);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error(`Spotify Soloist did not answer ${command.command}.`));
      }, this.options.commandTimeoutMs ?? 5000);
      timer.unref?.();
      this.pending.push({ command: command.command, reply, resolve, reject, timer });
      try {
        socket.send(encodeCommand(command));
      } catch (error) {
        clearTimeout(timer);
        this.pending.pop();
        reject(error instanceof Error ? error : new Error("Could not send to Spotify Soloist."));
      }
    });
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    const url = this.options.resolveUrl();
    if (!url) {
      this.scheduleReconnect();
      return;
    }
    const factory = this.options.createSocket ?? ((target: string) => new WebSocket(target) as unknown as WebSocketLike);
    let socket: WebSocketLike;
    try {
      socket = factory(url);
    } catch (error) {
      this.log(`could not open ${url}: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.connected = true;
      this.log(`connected to ${url}`);
      this.emit("connected");
    };
    socket.onmessage = (message) => {
      if (this.socket !== socket) return;
      this.handleMessage(typeof message.data === "string" ? message.data : String(message.data));
    };
    socket.onerror = () => {
      // onclose follows; reconnect happens there.
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      const wasConnected = this.connected;
      this.socket = null;
      this.connected = false;
      this.failPending(new Error("Spotify Soloist connection closed."));
      if (wasConnected) {
        this.log("connection closed");
        this.emit("disconnected");
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.options.reconnectMs ?? 1000);
    this.reconnectTimer.unref?.();
  }

  private handleMessage(raw: string): void {
    const event = parseEvent(raw);
    const before = this.stateValue;
    this.stateValue = reduceState(before, event);
    this.settlePending(event);
    this.emit("event", event);
    if (this.stateValue !== before) this.emit("state", this.stateValue, before);
  }

  private settlePending(event: SoloistEvent): void {
    if (event.type === "error") {
      const next = this.pending.shift();
      if (!next) {
        this.log(`error: ${event.message}`);
        return;
      }
      clearTimeout(next.timer);
      next.reject(new Error(event.message));
      return;
    }
    // Broadcast events (auth_state on connect, queue_changed pushes) can arrive between a
    // command and its reply, so match the first pending command waiting for this event type.
    const index = this.pending.findIndex((item) => item.reply === event.type);
    if (index < 0) return;
    if (event.type === "command_result") {
      const exact = this.pending.findIndex((item) => item.reply === "command_result" && item.command === event.command);
      if (exact >= 0) {
        const [match] = this.pending.splice(exact, 1);
        clearTimeout(match!.timer);
        match!.resolve(event);
        return;
      }
    }
    const [match] = this.pending.splice(index, 1);
    clearTimeout(match!.timer);
    match!.resolve(event);
  }

  private failPending(error: Error): void {
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      clearTimeout(item.timer);
      item.reject(error);
    }
  }

  private log(line: string): void {
    this.options.log?.(line);
  }
}
