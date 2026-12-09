import { findMutualVoice, type GuildVoiceSnapshot } from "../decision/voiceLookup.js";
import type { VoicePresence } from "../types.js";

const VOICE_CHANNEL_TYPES = new Set<number>([2, 13]);

interface VoiceStatePayload {
  user_id?: string;
  channel_id?: string | null;
  guild_id?: string;
}

interface ChannelPayload {
  id?: string;
  name?: string;
  type?: number;
}

interface GuildPayload {
  id?: string;
  name?: string;
  properties?: { id?: string; name?: string };
  channels?: ChannelPayload[];
  voice_states?: VoiceStatePayload[];
}

interface RawPacket {
  t?: string | null;
  d?: Record<string, unknown> | null;
}

/**
 * Voice roster built from raw gateway packets.
 *
 * This user-account client identifies with PRIORITIZED_READY_PAYLOAD, so the
 * initial voice states arrive in READY_SUPPLEMENTAL, and with
 * PASSIVE_GUILD_UPDATE_V2, so later changes for guilds the session has not
 * opened arrive as PASSIVE_UPDATE_V2 instead of VOICE_STATE_UPDATE.
 * The discord.js fork does not handle those events.
 */
export class GatewayVoiceCache {
  private readonly guildNames = new Map<string, string>();
  private readonly channelNames = new Map<string, string>();
  private readonly channelTypes = new Map<string, number>();
  private readonly voice = new Map<string, Map<string, string>>();

  apply(packet: RawPacket): void {
    const type = packet.t ?? "";
    const data = packet.d;
    if (!data || typeof data !== "object") return;

    if (type === "READY") {
      const guilds = Array.isArray(data.guilds) ? data.guilds : [];
      for (const guild of guilds) this.rememberGuild(guild);
      return;
    }

    if (type === "READY_SUPPLEMENTAL") {
      const guilds = Array.isArray(data.guilds) ? data.guilds : [];
      for (const guild of guilds) {
        const id = this.rememberGuild(guild);
        if (!id) continue;
        const states = (guild as GuildPayload).voice_states;
        if (Array.isArray(states)) this.replaceGuildVoice(id, states);
      }
      return;
    }

    if (type === "GUILD_CREATE") {
      const id = this.rememberGuild(data);
      if (!id) return;
      const guild = data as GuildPayload;
      if (Array.isArray(guild.channels)) this.rememberChannels(guild.channels);
      if (Array.isArray(guild.voice_states)) this.replaceGuildVoice(id, guild.voice_states);
      return;
    }

    if (type === "CHANNEL_CREATE" || type === "CHANNEL_UPDATE") {
      const channel = data as ChannelPayload & { guild_id?: string };
      if (typeof channel.id === "string") {
        this.rememberChannel(channel.id, channel.name ?? "", channel.type);
      }
      return;
    }

    if (type === "GUILD_DELETE") {
      const id = guildIdOf(data);
      if (id && data.unavailable !== true) this.voice.delete(id);
      return;
    }

    if (type === "VOICE_STATE_UPDATE_BATCH") {
      const states = Array.isArray(data.voice_states) ? (data.voice_states as VoiceStatePayload[]) : [];
      for (const state of states) {
        if (!state?.user_id) continue;
        const guildId =
          typeof state.guild_id === "string"
            ? state.guild_id
            : typeof data.guild_id === "string"
              ? data.guild_id
              : "";
        if (!guildId) continue;
        this.setUserVoice(guildId, state.user_id, typeof state.channel_id === "string" ? state.channel_id : null);
      }
      return;
    }

    if (type === "VOICE_STATE_UPDATE") {
      const guildId = typeof data.guild_id === "string" ? data.guild_id : "";
      const userId = typeof data.user_id === "string" ? data.user_id : "";
      if (!guildId || !userId) return;
      this.setUserVoice(guildId, userId, typeof data.channel_id === "string" ? data.channel_id : null);
      return;
    }

    if (type === "PASSIVE_UPDATE_V1") {
      const guildId = typeof data.guild_id === "string" ? data.guild_id : "";
      if (!guildId) return;
      if (Array.isArray(data.voice_states)) this.replaceGuildVoice(guildId, data.voice_states as VoiceStatePayload[]);
      return;
    }

    if (type === "PASSIVE_UPDATE_V2") {
      const guildId = typeof data.guild_id === "string" ? data.guild_id : "";
      if (!guildId) return;
      if (Array.isArray(data.updated_voice_states)) {
        for (const state of data.updated_voice_states as VoiceStatePayload[]) {
          if (!state?.user_id) continue;
          this.setUserVoice(guildId, state.user_id, state.channel_id ?? null);
        }
      }
      if (Array.isArray(data.removed_voice_states)) {
        for (const userId of data.removed_voice_states) {
          if (typeof userId === "string") this.setUserVoice(guildId, userId, null);
        }
      }
    }
  }

  rememberGuildName(guildId: string, name: string): void {
    if (guildId && name.trim()) this.guildNames.set(guildId, name.trim());
  }

  rememberChannel(channelId: string, name: string, type?: number): void {
    if (!channelId) return;
    const trimmed = name.trim();
    // Discord can label a channel the session has not loaded as ___hidden___.
    // Keep a real name we already learned from REST instead of replacing it.
    if (trimmed && trimmed !== "___hidden___") this.channelNames.set(channelId, trimmed);
    else if (trimmed && !this.channelNames.has(channelId)) this.channelNames.set(channelId, trimmed);
    if (typeof type === "number") this.channelTypes.set(channelId, type);
  }

  guildIds(): string[] {
    const ids = new Set<string>([...this.guildNames.keys(), ...this.voice.keys()]);
    return [...ids];
  }

  presencesForUser(userId: string): VoicePresence[] {
    const snapshots: GuildVoiceSnapshot[] = [];
    for (const [guildId, users] of this.voice) {
      const voice = [];
      for (const [memberId, channelId] of users) {
        const channelType = this.channelTypes.get(channelId);
        if (channelType !== undefined && !VOICE_CHANNEL_TYPES.has(channelType)) continue;
        voice.push({
          userId: memberId,
          channelId,
          channelName: this.channelNames.get(channelId) || "voice channel",
        });
      }
      snapshots.push({
        guildId,
        guildName: this.guildNames.get(guildId) || "server",
        mutual: true,
        voice,
      });
    }
    return findMutualVoice(snapshots, userId);
  }

  guildName(guildId: string): string | undefined {
    return this.guildNames.get(guildId);
  }

  channelName(channelId: string): string | undefined {
    return this.channelNames.get(channelId);
  }

  channelType(channelId: string): number | undefined {
    return this.channelTypes.get(channelId);
  }

  /** Voice or stage channels that currently have at least one member. */
  occupiedVoiceChannels(): Array<{ guildId: string; channelId: string }> {
    const found: Array<{ guildId: string; channelId: string }> = [];
    const seen = new Set<string>();
    for (const [guildId, users] of this.voice) {
      for (const channelId of users.values()) {
        if (seen.has(channelId)) continue;
        const type = this.channelTypes.get(channelId);
        if (type !== undefined && !VOICE_CHANNEL_TYPES.has(type)) continue;
        seen.add(channelId);
        found.push({ guildId, channelId });
      }
    }
    return found;
  }

  summary(): string {
    const parts: string[] = [];
    for (const [guildId, users] of this.voice) {
      const guildName = this.guildNames.get(guildId) || guildId;
      const people = [...users.entries()].map(([userId, channelId]) => {
        const channelName = this.channelNames.get(channelId) || channelId;
        return `${userId}@${channelName}`;
      });
      parts.push(`${guildName}: ${people.join(", ") || "nobody"}`);
    }
    return parts.join(" | ") || "no voice states";
  }

  private rememberGuild(raw: unknown): string | null {
    if (!raw || typeof raw !== "object") return null;
    const guild = raw as GuildPayload;
    const id = guildIdOf(guild);
    if (!id) return null;
    const name = guild.name || guild.properties?.name;
    if (name) this.guildNames.set(id, name);
    if (Array.isArray(guild.channels)) this.rememberChannels(guild.channels);
    return id;
  }

  private rememberChannels(channels: ChannelPayload[]): void {
    for (const channel of channels) {
      if (!channel?.id) continue;
      this.rememberChannel(channel.id, channel.name ?? "", channel.type);
    }
  }

  private replaceGuildVoice(guildId: string, states: VoiceStatePayload[]): void {
    const next = new Map<string, string>();
    for (const state of states) {
      if (!state?.user_id || !state.channel_id) continue;
      next.set(state.user_id, state.channel_id);
    }
    this.voice.set(guildId, next);
  }

  private setUserVoice(guildId: string, userId: string, channelId: string | null): void {
    const users = this.voice.get(guildId) ?? new Map<string, string>();
    if (!channelId) users.delete(userId);
    else users.set(userId, channelId);
    this.voice.set(guildId, users);
  }
}

function guildIdOf(raw: object): string | null {
  const guild = raw as GuildPayload;
  if (typeof guild.id === "string" && guild.id) return guild.id;
  if (typeof guild.properties?.id === "string" && guild.properties.id) return guild.properties.id;
  return null;
}
