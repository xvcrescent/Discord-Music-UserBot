import type { VoicePresence } from "../types.js";

/**
 * Decide whether a command needs a live voice-state lookup.
 *
 * Voice states for every server already arrive on the gateway for free (READY and
 * the passive updates after it) and are kept in a local cache, so most commands
 * never need anything else. A live lookup (subscribing to the servers over the
 * gateway, then reading the cache again) happens only when someone who is not in
 * the voice channel the bot is already in asks it to go somewhere.
 */
export type LookupKind = "join" | "request" | "other";

export function requesterInBotChannel(botChannelIds: Iterable<string>, requesterPresences: VoicePresence[]): boolean {
  const mine = new Set(botChannelIds);
  if (mine.size === 0) return false;
  return requesterPresences.some((presence) => mine.has(presence.channelId));
}

export function needsLiveVoiceLookup(input: {
  kind: LookupKind;
  inBotChannel: boolean;
  cachedPresenceCount: number;
}): boolean {
  if (input.inBotChannel) return false;
  if (input.kind === "join") return true;
  if (input.kind === "request") return input.cachedPresenceCount === 0;
  return false;
}
