import { channelKey, type VoicePresence } from "../types.js";

export interface GuildVoiceMember {
  userId: string;
  channelId: string | null;
  channelName: string;
}

/** One server the decision layer can see. `mutual` is false when the account is not in it. */
export interface GuildVoiceSnapshot {
  guildId: string;
  guildName: string;
  mutual: boolean;
  voice: GuildVoiceMember[];
}

export type VoiceClassification =
  | { status: "none" }
  | { status: "one"; presence: VoicePresence }
  | { status: "ambiguous"; presences: VoicePresence[] };

/**
 * Voice channels `userId` is in, limited to servers both people share.
 * More than one hit is left unresolved — the caller must ask which server.
 */
export function findMutualVoice(
  guilds: readonly GuildVoiceSnapshot[],
  userId: string,
): VoicePresence[] {
  const found: VoicePresence[] = [];
  const seen = new Set<string>();
  for (const guild of guilds) {
    if (!guild.mutual) continue;
    for (const member of guild.voice) {
      if (member.userId !== userId || !member.channelId) continue;
      const presence: VoicePresence = {
        guildId: guild.guildId,
        guildName: guild.guildName,
        channelId: member.channelId,
        channelName: member.channelName || "voice channel",
      };
      const key = channelKey(presence);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(presence);
    }
  }
  return found;
}

export function classifyVoice(presences: readonly VoicePresence[]): VoiceClassification {
  if (presences.length === 0) return { status: "none" };
  if (presences.length === 1) return { status: "one", presence: presences[0]! };
  return { status: "ambiguous", presences: [...presences] };
}

export type ServerChoice =
  | { status: "chosen"; presence: VoicePresence }
  | { status: "none" }
  | { status: "ambiguous" };

function choiceLabels(presence: VoicePresence): string[] {
  const guild = presence.guildName.toLowerCase();
  const channel = presence.channelName.toLowerCase();
  return [
    guild,
    channel,
    `${guild} — ${channel}`,
    `${guild} - ${channel}`,
    `${guild} / ${channel}`,
    `${guild} ${channel}`,
  ];
}

/** Match a follow-up DM to one of the offered servers. Numbers are 1-based. */
export function matchServerChoice(text: string, presences: readonly VoicePresence[]): ServerChoice {
  const raw = text.trim();
  const query = raw.toLowerCase();
  if (!query) return { status: "none" };

  if (/^\d+$/.test(query)) {
    const index = Number(query);
    if (index >= 1 && index <= presences.length) {
      return { status: "chosen", presence: presences[index - 1]! };
    }
    return { status: "none" };
  }

  const byId = presences.filter((presence) => presence.guildId === raw || presence.channelId === raw);
  if (byId.length === 1) return { status: "chosen", presence: byId[0]! };
  if (byId.length > 1) return { status: "ambiguous" };

  const byLabel = presences.filter((presence) => choiceLabels(presence).includes(query));
  if (byLabel.length === 1) return { status: "chosen", presence: byLabel[0]! };
  if (byLabel.length > 1) return { status: "ambiguous" };
  return { status: "none" };
}

export type ControlTarget =
  | { status: "none" }
  | { status: "one"; channelKey: string }
  | { status: "ambiguous"; presences: VoicePresence[] };

/**
 * Pick which queue a control applies to.
 * Several live voice channels are never guessed. With none, a single existing
 * session is used so someone who just stepped out can still say stop or leave.
 */
export function resolveControlTarget(input: {
  presences: readonly VoicePresence[];
  sessions: readonly VoicePresence[];
}): ControlTarget {
  if (input.presences.length === 1) {
    return { status: "one", channelKey: channelKey(input.presences[0]!) };
  }
  if (input.presences.length > 1) {
    return { status: "ambiguous", presences: [...input.presences] };
  }
  if (input.sessions.length === 1) {
    return { status: "one", channelKey: channelKey(input.sessions[0]!) };
  }
  if (input.sessions.length > 1) {
    return { status: "ambiguous", presences: [...input.sessions] };
  }
  return { status: "none" };
}
