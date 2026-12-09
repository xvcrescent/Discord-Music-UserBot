import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Track, VoicePresence } from "../types.js";

export interface ResumeState {
  /** Discord user id of the account that saved this state. Missing in files from older versions. */
  savedByUserId?: string;
  savedAt: number;
  seekSeconds: number;
  presence: VoicePresence;
  current: Track;
  upcoming: Track[];
  paused?: boolean;
}

export function readResumeState(filePath: string): ResumeState | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ResumeState;
    if (!parsed?.presence?.channelId || !parsed.current?.title) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeResumeState(filePath: string, state: ResumeState): void {
  const temporary = `${filePath}.tmp`;
  writeFileSync(temporary, JSON.stringify(state));
  renameSync(temporary, filePath);
}

export function clearResumeState(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // already gone
  }
}

/**
 * Continue from the position saved at shutdown.
 * Do not add the time the process was offline: that gap was silence, and the
 * timestamp to preserve is the one at restart.
 */
export function resumedTracks(state: ResumeState): Track[] {
  const seek = Math.max(0, state.seekSeconds);
  // Every restored track is silent: no "Now playing" and no error posts, including queued ones.
  return [
    { ...state.current, seekSeconds: seek, announce: false, silent: true },
    ...state.upcoming.map((track) => ({ ...track, announce: false, silent: true })),
  ];
}

export const OTHER_ACCOUNT_RESUME_LOG = "[resume] saved state belongs to another account; starting fresh";

export type SavedStateOwner = "same-account" | "other-account" | "missing";

/**
 * A new Discord token or account is a fresh start: saved playback is only restored when it
 * was saved by the account that is logged in now. State without a saved id (older versions,
 * or shipped in a package) counts as another account.
 */
export function savedStateOwner(
  state: { savedByUserId?: unknown } | null,
  currentUserId: string | null | undefined,
): SavedStateOwner {
  if (!state) return "missing";
  const savedBy = typeof state.savedByUserId === "string" ? state.savedByUserId : "";
  if (!savedBy || !currentUserId || savedBy !== currentUserId) return "other-account";
  return "same-account";
}

export interface StartupResumePlan {
  /** Which saved state to continue, if any. */
  resumeFrom: "resume" | "now-playing" | null;
  discardResume: boolean;
  discardNowPlaying: boolean;
  /** True when something was thrown away because it belongs to another account. */
  otherAccount: boolean;
}

export function planStartupResume(input: {
  currentUserId: string | null | undefined;
  resume: { savedByUserId?: unknown } | null;
  nowPlaying: { savedByUserId?: unknown } | null;
}): StartupResumePlan {
  const resumeOwner = savedStateOwner(input.resume, input.currentUserId);
  const nowPlayingOwner = savedStateOwner(input.nowPlaying, input.currentUserId);
  const discardResume = resumeOwner === "other-account";
  const discardNowPlaying = nowPlayingOwner === "other-account";
  const resumeFrom =
    resumeOwner === "same-account" ? "resume" : nowPlayingOwner === "same-account" ? "now-playing" : null;
  return { resumeFrom, discardResume, discardNowPlaying, otherAccount: discardResume || discardNowPlaying };
}

export function copyResumeAudio(sourcePath: string, destinationPath: string): string | null {
  if (!path.isAbsolute(sourcePath) || !existsSync(sourcePath)) return null;
  copyFileSync(sourcePath, destinationPath);
  return destinationPath;
}
