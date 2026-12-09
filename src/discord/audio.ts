import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { YoutubeFallback } from "../youtube/botCheckFallback.js";
import { createYoutubeDownloader, type SpawnFn, type YtdlpExtras } from "../youtube/ytdlp.js";
import type { PlaybackHandle } from "../playback/player.js";
import type { Equalizer } from "../audio/equalizer.js";
import type { Track } from "../types.js";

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

export function playFile(connection: VoiceConnectionLike, filePath: string, equalizer?: Equalizer, seekSeconds = 0): PlaybackHandle {
  let ffmpeg: ChildProcess | null = null;
  let dispatcher: AudioDispatcherLike;
  if (equalizer) {
    const seekArgs = seekSeconds > 0.5 ? ["-ss", String(seekSeconds)] : [];
    const ffmpegBinary = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
    ffmpeg = spawn(
      ffmpegBinary,
      ["-hide_banner", "-loglevel", "error", ...seekArgs, "-i", filePath, "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const pcm = ffmpeg.stdout;
    if (!pcm) throw new Error("ffmpeg did not open an audio pipe");
    ffmpeg.stderr?.setEncoding("utf8");
    ffmpeg.stderr?.on("data", (chunk: string) => {
      const line = chunk.trim();
      if (line) console.error("[eq-ffmpeg]", line.slice(0, 400));
    });
    const filtered = equalizer.createStream();
    pcm.pipe(filtered);
    dispatcher = connection.playAudio(filtered, { volume: false, type: "converted" });
  } else {
    dispatcher = connection.playAudio(filePath, { volume: false, type: "unknown" });
  }
  let settled = false;
  let stopped = false;
  let resolveDone: (value: "finished" | "stopped") => void = () => undefined;
  let rejectDone: (error: Error) => void = () => undefined;
  const done = new Promise<"finished" | "stopped">((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const finish = (kind: "finished" | "stopped") => {
    if (settled) return;
    settled = true;
    resolveDone(kind);
  };
  const finishPlayback = () => {
    ffmpeg?.kill("SIGKILL");
    finish(stopped ? "stopped" : "finished");
  };
  dispatcher.once("finish", finishPlayback);
  dispatcher.once("close", finishPlayback);
  ffmpeg?.once("error", (error) => {
    if (settled) return;
    settled = true;
    rejectDone(error instanceof Error ? error : new Error("Audio playback failed"));
  });
  dispatcher.once("error", (error) => {
    if (settled) return;
    settled = true;
    rejectDone(error instanceof Error ? error : new Error("Audio playback failed"));
  });
  return {
    done,
    pause: () => dispatcher.pause(true),
    resume: () => dispatcher.resume(),
    stop: () => {
      stopped = true;
      ffmpeg?.kill("SIGKILL");
      dispatcher.destroy();
      finish("stopped");
    },
    cleanup: async () => undefined,
  };
}

export function createAudioStarter(options: {
  binary: string;
  spawnImpl?: SpawnFn;
  extras?: () => YtdlpExtras;
  fallback?: YoutubeFallback;
  play: (filePath: string, seekSeconds?: number) => PlaybackHandle;
  onFile?: (track: Track, filePath: string) => void;
}) {
  const downloader = createYoutubeDownloader({
    binary: options.binary,
    spawnImpl: options.spawnImpl,
    extras: options.extras,
    fallback: options.fallback,
  });
  return async function start(track: Track, ctx: { signal: AbortSignal }): Promise<PlaybackHandle> {
    if (ctx.signal.aborted) throw new Error("cancelled");
    const file = await downloader.materialize(track.searchQuery, track.directUrl, ctx.signal);
    if (ctx.signal.aborted) {
      await file.cleanup();
      throw new Error("cancelled");
    }
    options.onFile?.(track, file.filePath);
    const playback = options.play(file.filePath, track.seekSeconds ?? 0);
    return {
      done: playback.done,
      pause: () => playback.pause(),
      resume: () => playback.resume(),
      stop: () => playback.stop(),
      cleanup: async () => {
        await playback.cleanup().catch(() => undefined);
        await file.cleanup();
      },
    };
  };
}
