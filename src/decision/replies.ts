import { placeLabel, type ControlName, type VoicePresence } from "../types.js";
import { formatHelpText } from "./commandCatalog.js";

export const NOT_IN_VOICE =
  "I couldn't find you in a voice channel in any server we both share. Join one and send the song again.";

export const OTHER_LINK =
  "This version plays Spotify only. Send a song name or a Spotify track, album, or playlist link.";

export const JOIN_NOT_IN_VOICE =
  "I couldn't find you in a voice channel in any server we both share. Join one and send join again.";

export const DENY_TEXT = "You can't use this player.";

export const HELP_TEXT = formatHelpText();

export function formatServerList(presences: readonly VoicePresence[]): string {
  return presences
    .map((presence, index) => `${index + 1}. ${placeLabel(presence)}`)
    .join("\n");
}

export function formatRequestAsk(presences: readonly VoicePresence[], query: string): string {
  return [
    "You're in voice in more than one server, so I won't guess. Reply with a number:",
    formatServerList(presences),
    `I'll play this once you choose: ${query}`,
  ].join("\n");
}

export function formatControlAsk(control: ControlName, presences: readonly VoicePresence[]): string {
  return [
    `You're in voice in more than one server. Reply with a number and I'll ${control} there:`,
    formatServerList(presences),
  ].join("\n");
}

export function formatAmbiguousChoice(presences: readonly VoicePresence[]): string {
  return ["That matches more than one server. Reply with the number:", formatServerList(presences)].join(
    "\n",
  );
}

export function formatJoinAsk(presences: readonly VoicePresence[]): string {
  return [
    "You're in voice in more than one server, so I won't guess. Reply with a number and I'll join you there:",
    formatServerList(presences),
  ].join("\n");
}

export function formatJoinReply(presence: VoicePresence, resumed: boolean): string {
  const where = `${presence.channelName} in ${presence.guildName}`;
  return resumed ? `Rejoined ${where}.` : `Joined ${where}.`;
}
