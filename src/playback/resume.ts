import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { VoicePresence } from "../types.js";

/**
 * What a restart restores. Spotify keeps the queue and position itself (Soloist stores its
 * own session), so the bot only remembers which voice channel it was in and whether
 * Spotify was playing.
 */
export interface ResumeState {
  /** Discord user id of the account that saved this state. Missing in files from older versions. */
  savedByUserId?: string;
  savedAt: number;
  presence: VoicePresence;
  /** Spotify was playing on this bot when the state was saved. */
  playing: boolean;
}

export function readResumeState(filePath: string): ResumeState | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ResumeState>;
    if (!parsed?.presence?.channelId || !parsed.presence.guildId) return null;
    return {
      savedByUserId: typeof parsed.savedByUserId === "string" ? parsed.savedByUserId : undefined,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
      presence: parsed.presence,
      playing: parsed.playing === true,
    };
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
  /** Rejoin the saved voice channel (silently: no DMs, no channel posts). */
  resume: boolean;
  /** Delete the saved file without using it. */
  discard: boolean;
  /** True when something was thrown away because it belongs to another account. */
  otherAccount: boolean;
}

/**
 * `legacy` is any file the YouTube version left behind (now-playing.json). Those can never
 * be resumed here; they are deleted, and count as another account's state when they lack a
 * matching id, so a new account still starts fresh.
 */
export function planStartupResume(input: {
  currentUserId: string | null | undefined;
  resume: { savedByUserId?: unknown } | null;
  legacy?: { savedByUserId?: unknown } | null;
}): StartupResumePlan & { discardLegacy: boolean } {
  const owner = savedStateOwner(input.resume, input.currentUserId);
  const legacyOwner = savedStateOwner(input.legacy ?? null, input.currentUserId);
  return {
    resume: owner === "same-account",
    discard: owner === "other-account",
    discardLegacy: legacyOwner !== "missing",
    otherAccount: owner === "other-account" || legacyOwner === "other-account",
  };
}
