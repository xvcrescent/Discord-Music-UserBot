/** A voice channel the requester is currently in, on a server both accounts share. */
export interface VoicePresence {
  guildId: string;
  guildName: string;
  channelId: string;
  channelName: string;
}

export interface Track {
  title: string;
  artist: string | null;
  /** Text passed to YouTube search when `directUrl` is absent. */
  searchQuery: string;
  /** A direct media URL (for example a YouTube link). Skips text search. */
  directUrl: string | null;
  requestedBy: string;
  replyChannelId: string;
  /** When false, the initial DM already announced this track. */
  announce: boolean;
  /** Seconds into the track to start from, used when resuming after a restart. */
  seekSeconds?: number;
  /**
   * Restored by the automatic startup resume. Such tracks never post "Now playing" or
   * "Couldn't play" messages, so a restart stays silent in DMs and server channels.
   */
  silent?: boolean;
}

export type ControlName = "skip" | "stop" | "leave" | "queue" | "pause" | "resume" | "remove";

export type SpotifyKind = "track" | "album" | "playlist";

export interface SpotifyTarget {
  kind: SpotifyKind;
  id: string;
}

export interface PendingChoice {
  kind: "request" | "control" | "join";
  control?: ControlName;
  query?: string;
  positions?: number[];
  presences: VoicePresence[];
  createdAt: number;
}

export function channelKey(presence: Pick<VoicePresence, "guildId" | "channelId">): string {
  return `${presence.guildId}:${presence.channelId}`;
}

export function trackLabel(track: Pick<Track, "title" | "artist">): string {
  return track.artist ? `${track.artist} — ${track.title}` : track.title;
}

export function placeLabel(presence: Pick<VoicePresence, "guildName" | "channelName">): string {
  return `${presence.guildName} / ${presence.channelName}`;
}
