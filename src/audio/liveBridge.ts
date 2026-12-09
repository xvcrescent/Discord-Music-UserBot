import type { Readable, Transform } from "node:stream";

export interface BridgeDispatcher {
  destroy(): void;
  once(event: "finish" | "close" | "error", listener: (...args: unknown[]) => void): void;
}

export interface LiveAudioBridgeOptions {
  /** Subscribe to raw PCM chunks (s16le, 48 kHz, stereo). Returns an unsubscribe function. */
  subscribe(listener: (chunk: Buffer) => void): () => void;
  /** A fresh filter stream per playback run (the equalizer). */
  createFilter(): Transform;
  /** Start sending a PCM stream into the voice connection. */
  play(stream: Readable): BridgeDispatcher;
  /** Drop audio instead of buffering more than this much (default: 1 second). */
  maxBufferedBytes?: number;
  log?: (line: string) => void;
}

const FRAME_BYTES = 4; // 16-bit stereo
const ONE_SECOND = 48_000 * FRAME_BYTES;

/**
 * Connects the always-running capture to the voice connection only while Spotify is
 * playing. While paused, captured audio is thrown away, so a resume never replays
 * stale buffered sound. Chunks are kept frame-aligned when dropping.
 */
export class LiveAudioBridge {
  private filter: Transform | null = null;
  private dispatcher: BridgeDispatcher | null = null;
  private remainder: Buffer = Buffer.alloc(0);
  private unsubscribe: (() => void) | null = null;
  private wanted = false;
  private droppedBytes = 0;

  constructor(private readonly options: LiveAudioBridgeOptions) {}

  isFlowing(): boolean {
    return this.dispatcher !== null;
  }

  /** Turn audio on or off. Safe to call repeatedly. */
  setFlowing(on: boolean): void {
    this.wanted = on;
    if (!this.unsubscribe) this.unsubscribe = this.options.subscribe((chunk) => this.onChunk(chunk));
    if (on && !this.dispatcher) this.open();
    if (!on && this.dispatcher) this.close();
  }

  /** Re-open after the voice connection changed (join, rejoin), if audio should be flowing. */
  restart(): void {
    this.close();
    if (this.wanted) this.open();
  }

  shutdown(): void {
    this.wanted = false;
    this.close();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private open(): void {
    let filter: Transform;
    let dispatcher: BridgeDispatcher;
    try {
      filter = this.options.createFilter();
      dispatcher = this.options.play(filter);
    } catch (error) {
      this.options.log?.(`could not start voice audio: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.filter = filter;
    this.dispatcher = dispatcher;
    this.remainder = Buffer.alloc(0);
    const ended = () => {
      if (this.dispatcher !== dispatcher) return;
      this.filter = null;
      this.dispatcher = null;
    };
    dispatcher.once("finish", ended);
    dispatcher.once("close", ended);
    dispatcher.once("error", (error) => {
      this.options.log?.(`voice audio error: ${error instanceof Error ? error.message : String(error)}`);
      ended();
    });
  }

  private close(): void {
    const filter = this.filter;
    const dispatcher = this.dispatcher;
    this.filter = null;
    this.dispatcher = null;
    this.remainder = Buffer.alloc(0);
    try {
      dispatcher?.destroy();
    } catch {
      // already closed
    }
    filter?.destroy();
  }

  private onChunk(chunk: Buffer): void {
    const filter = this.filter;
    if (!filter) return;
    const input = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    const usable = input.length - (input.length % FRAME_BYTES);
    this.remainder = usable === input.length ? Buffer.alloc(0) : Buffer.from(input.subarray(usable));
    if (usable === 0) return;
    const limit = this.options.maxBufferedBytes ?? ONE_SECOND;
    if (filter.writableLength + filter.readableLength > limit) {
      this.droppedBytes += usable;
      if (this.droppedBytes >= ONE_SECOND * 5) {
        this.options.log?.("voice audio is falling behind; dropped 5s of captured audio");
        this.droppedBytes = 0;
      }
      return;
    }
    filter.write(input.subarray(0, usable));
  }
}
