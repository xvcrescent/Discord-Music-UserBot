import { placeLabel, trackLabel, type ControlName, type Track, type VoicePresence } from "../types.js";
import { formatHelpText } from "./commandCatalog.js";

export const NOT_IN_VOICE =
  "I couldn't find you in a voice channel in any server we both share. Join one and send the song again.";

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

export function formatEnqueue(input: {
  started: Track | null;
  queued: Track[];
  presence: VoicePresence;
  note?: string;
  position: number;
}): string {
  const where = placeLabel(input.presence);
  const lines: string[] = [];
  if (input.note) lines.push(input.note);
  if (input.started) {
    const more =
      input.queued.length > 0
        ? ` Queued ${input.queued.length} more.`
        : "";
    lines.push(`Playing ${trackLabel(input.started)} in ${where}.${more}`);
  } else if (input.queued.length === 1) {
    lines.push(`Queued ${trackLabel(input.queued[0]!)} (#${input.position}) in ${where}.`);
  } else {
    lines.push(`Queued ${input.queued.length} tracks in ${where}, starting at #${input.position}.`);
  }
  return lines.join("\n");
}

export function formatQueue(
  presence: VoicePresence,
  current: Track | null,
  upcoming: readonly Track[],
  paused: boolean,
): string {
  const where = placeLabel(presence);
  if (!current && upcoming.length === 0) return `Nothing is queued in ${where}.`;
  const lines = [`Queue for ${where}${paused ? " (paused)" : ""}:`];
  const listed = current ? [current, ...upcoming] : [...upcoming];
  listed.slice(0, 20).forEach((track, index) => {
    const prefix = current && index === 0 ? "Now playing: " : "";
    lines.push(`${index + 1}. ${prefix}${trackLabel(track)}`);
  });
  if (listed.length > 20) lines.push(`…and ${listed.length - 20} more`);
  return lines.join("\n");
}
