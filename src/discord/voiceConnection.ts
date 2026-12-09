import type { Readable } from "node:stream";

/** The parts of the selfbot library's voice connection the bot uses. */
export interface VoiceConnectionLike {
  playAudio(resource: string | Readable, options?: { volume?: number | false; type?: string }): AudioDispatcherLike;
  disconnect(): void;
  status?: number;
  sockets?: { udp?: unknown; ws?: { ws?: { readyState?: number } } | null };
  on?(event: "error", listener: (error: unknown) => void): void;
}

export interface AudioDispatcherLike {
  pause(silence?: boolean): void;
  resume(): void;
  destroy(): void;
  on(event: "finish" | "close" | "error", listener: (...args: unknown[]) => void): void;
  once(event: "finish" | "close" | "error", listener: (...args: unknown[]) => void): void;
}
