import { findMutualVoice, type GuildVoiceSnapshot } from "../decision/voiceLookup.js";
import type { VoicePresence } from "../types.js";

const VOICE_CHANNEL_TYPES = new Set<number | string>([2, 13, "GUILD_VOICE", "GUILD_STAGE_VOICE"]);

interface VoiceStateLike {
  id?: string;
  userId?: string;
  channelId?: string | null;
  channel?: { id?: string; name?: string; type?: number | string } | null;
}

interface GuildLike {
  id?: string;
  name?: string;
  voiceStates?: { cache?: unknown };
  channels?: { cache?: { get?: (id: string) => { name?: string; type?: number | string } | undefined } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function cacheValues(cache: unknown): unknown[] {
  if (!cache) return [];
  if (cache instanceof Map) return [...cache.values()];
  if (Array.isArray(cache)) return cache;
  if (isRecord(cache) && typeof cache.values === "function") {
    return [...(cache.values as () => Iterable<unknown>)()];
  }
  return [];
}

function channelName(guild: GuildLike, state: VoiceStateLike): { name: string; type: number | string | undefined } {
  const cached = state.channel ?? (state.channelId ? guild.channels?.cache?.get?.(state.channelId) : undefined);
  return {
    name: cached?.name?.trim() || "voice channel",
    type: cached?.type,
  };
}

/** Map the gateway cache into snapshots. Every cached guild is one the account is in. */
export function guildsToSnapshots(guilds: Iterable<unknown>): GuildVoiceSnapshot[] {
  const snapshots: GuildVoiceSnapshot[] = [];
  for (const guild of guilds) {
    if (!isRecord(guild)) continue;
    const typed = guild as GuildLike;
    if (!typed.id) continue;
    const voice = cacheValues(typed.voiceStates?.cache).flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const state = entry as VoiceStateLike;
      const userId = state.userId || state.id;
      if (!userId || !state.channelId) return [];
      const channel = channelName(typed, state);
      if (channel.type !== undefined && !VOICE_CHANNEL_TYPES.has(channel.type)) return [];
      return [{ userId, channelId: state.channelId, channelName: channel.name }];
    });
    snapshots.push({
      guildId: typed.id,
      guildName: typed.name?.trim() || "server",
      mutual: true,
      voice,
    });
  }
  return snapshots;
}

export function presencesForUser(guilds: Iterable<unknown>, userId: string): VoicePresence[] {
  return findMutualVoice(guildsToSnapshots(guilds), userId);
}
