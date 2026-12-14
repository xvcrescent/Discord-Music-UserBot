/** A voice channel the requester is currently in, on a server both accounts share. */
export interface VoicePresence {
  guildId: string;
  guildName: string;
  channelId: string;
  channelName: string;
}

export type ControlName =
  | "skip"
  | "previous"
  | "stop"
  | "leave"
  | "queue"
  | "pause"
  | "resume"
  | "remove"
  | "now"
  | "shuffle"
  | "repeat";

export type SpotifyKind = "track" | "album" | "playlist";

export function spotifyUri(target: SpotifyTarget): string {
  return `spotify:${target.kind}:${target.id}`;
}

export interface SpotifyTarget {
  kind: SpotifyKind;
  id: string;
}

export interface PendingChoice {
  kind: "request" | "control" | "join";
  control?: ControlName;
  query?: string;
  positions?: number[];
  argument?: string;
  presences: VoicePresence[];
  /** A pending server choice for "join spam" rather than a plain join. */
  spam?: boolean;
  createdAt: number;
}

export function channelKey(presence: Pick<VoicePresence, "guildId" | "channelId">): string {
  return `${presence.guildId}:${presence.channelId}`;
}

export function placeLabel(presence: Pick<VoicePresence, "guildName" | "channelName">): string {
  return `${presence.guildName} / ${presence.channelName}`;
}
