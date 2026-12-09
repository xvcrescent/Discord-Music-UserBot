import { parseDmCommand } from "./commands.js";
import { isLikedSongsQuery } from "./likedSongs.js";
import { detectSpotifyTarget } from "./spotifyUrl.js";
import type { VoicePresence } from "../types.js";

const VOICE_TYPES = new Set<number | string>([2, 13, "GUILD_VOICE", "GUILD_STAGE_VOICE"]);

/** Guild voice (2) and stage (13) channels. Ordinary text channels are not side chats. */
export function isVoiceChatChannelType(type: unknown): boolean {
  return (typeof type === "number" || typeof type === "string") && VOICE_TYPES.has(type);
}

const YOUTUBE_LINK = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/\S+$/i;
const SPOTIFY_LINK = /^https?:\/\/open\.spotify\.com\/\S+$/i;

/**
 * Should a message in a voice channel's side chat be handled as a bot command?
 * Shared chats carry normal conversation, so bare text is never a song:
 * only known commands, "play <song>", and messages that are just a Spotify or YouTube link.
 */
export function isSideChatCommand(raw: string): boolean {
  const parsed = parseDmCommand(raw);
  switch (parsed.kind) {
    case "help":
    case "control":
    case "audio":
    case "join":
      return true;
    case "empty":
    case "bare-play":
      return false;
    case "request": {
      if (parsed.explicitPlay) return true;
      const text = parsed.query.trim();
      if (isLikedSongsQuery(text)) return true;
      if (/\s/.test(text)) return false;
      if (YOUTUBE_LINK.test(text)) return true;
      if (SPOTIFY_LINK.test(text) && detectSpotifyTarget(text)) return true;
      return /^spotify:(track|album|playlist):[A-Za-z0-9]+$/i.test(text);
    }
    default:
      return false;
  }
}

/** The voice channel that owns the chat is the target. */
export function sideChatPresence(input: {
  guildId: string;
  channelId: string;
  guildName?: string;
  channelName?: string;
}): VoicePresence {
  return {
    guildId: input.guildId,
    guildName: input.guildName || "server",
    channelId: input.channelId,
    channelName: input.channelName || "voice channel",
  };
}
