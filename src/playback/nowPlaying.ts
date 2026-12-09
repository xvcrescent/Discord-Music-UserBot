import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Track, VoicePresence } from "../types.js";

export interface NowPlayingState {
  /** Discord user id of the account that saved this state. Missing in files from older versions. */
  savedByUserId?: string;
  startedAt: number;
  baseSeek: number;
  presence: VoicePresence;
  current: Track;
  upcoming: Track[];
  audioPath: string;
}

export function readNowPlaying(filePath: string): NowPlayingState | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as NowPlayingState;
    if (!parsed?.presence?.channelId || !parsed.current?.title || !parsed.audioPath) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeNowPlaying(filePath: string, state: NowPlayingState): void {
  writeFileSync(filePath, JSON.stringify(state));
}

export function clearNowPlaying(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // already gone
  }
}

export function positionSeconds(state: NowPlayingState, now: number): number {
  const elapsed = Math.max(0, (now - state.startedAt) / 1000);
  return Math.max(0, state.baseSeek + elapsed);
}

export function copyNowPlayingAudio(sourcePath: string, destinationPath: string): string {
  copyFileSync(sourcePath, destinationPath);
  return destinationPath;
}

export function audioStillPresent(state: NowPlayingState): boolean {
  return existsSync(state.audioPath) && path.isAbsolute(state.audioPath);
}
