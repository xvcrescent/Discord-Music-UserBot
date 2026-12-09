import { spotifyConfigured, type AppConfig } from "./config.js";
import { decideIncoming, type Decision } from "./decision/incoming.js";
import { isDirectMediaUrl } from "./decision/spotifyUrl.js";
import { detectYoutubePlaylist } from "./decision/youtubePlaylist.js";
import type { YoutubeFallback } from "./youtube/botCheckFallback.js";
import { listYoutubePlaylist, ytdlpExtrasFor, type YtdlpExtras } from "./youtube/ytdlp.js";
import { formatEnqueue, formatJoinReply, formatQueue, JOIN_NOT_IN_VOICE, NOT_IN_VOICE } from "./decision/replies.js";
import type { Player, RequestResult } from "./playback/player.js";
import { formatEqualizer, type Equalizer } from "./audio/equalizer.js";
import type { AudioAdjustment, AudioBand } from "./decision/commands.js";
import type { SpotifyMetadata, SpotifyTrack } from "./spotify/client.js";
import { isLikedSongsQuery } from "./decision/likedSongs.js";
import type { SpotifyUserLibrary } from "./spotify/userLibrary.js";
import { clearNowPlaying } from "./playback/nowPlaying.js";
import { clearResumeState } from "./playback/resume.js";
import { fileURLToPath } from "node:url";
import { channelKey, trackLabel, type PendingChoice, type SpotifyTarget, type Track, type VoicePresence } from "./types.js";

export interface HandleDmInput {
  authorId: string;
  channelId: string;
  text: string;
  ownerId: string;
  config: AppConfig;
  presences: readonly VoicePresence[];
  sessions: readonly VoicePresence[];
  pending: PendingChoice | null;
  now: number;
  spotify: SpotifyMetadata | null;
  spotifyUser?: SpotifyUserLibrary | null;
  player: Player;
  equalizer: Equalizer;
  allowAnyone?: boolean;
  forcedPresence?: VoicePresence;
  rejoinVoice?: (presence: VoicePresence) => Promise<"joined" | "resumed">;
  leaveVoiceKeepQueue?: () => Promise<void>;
  /** Shared yt-dlp extras and bot-check fallback, so playlist lookups use what already worked. */
  ytdlpExtras?: () => YtdlpExtras;
  ytdlpFallback?: YoutubeFallback;
}

export interface HandleDmResult {
  replies: string[];
  nextPending: PendingChoice | null;
}

export async function handleDm(input: HandleDmInput): Promise<HandleDmResult> {
  const decision = decideIncoming({
    authorId: input.authorId,
    ownerId: input.ownerId,
    allowedUserIds: input.config.allowedUserIds,
    allowAnyone: input.allowAnyone,
    unauthorized: input.config.unauthorized,
    text: input.text,
    presences: input.presences,
    sessions: input.sessions,
    pending: input.pending,
    now: input.now,
    pendingTtlMs: input.config.pendingTtlMs,
    forcedPresence: input.forcedPresence,
    activeChannelKey: input.player.currentChannelKey(),
  });

  if (decision.type === "ignore") return { replies: [], nextPending: decision.nextPending };
  if (decision.type === "reply" || decision.type === "ask") {
    return { replies: [decision.text], nextPending: decision.nextPending };
  }
  if (decision.type === "control") {
    return { replies: [runControl(input.player, decision)], nextPending: decision.nextPending };
  }
  if (decision.type === "audio") {
    return {
      replies: [applyAudio(input.equalizer, decision.band, decision.adjustment)],
      nextPending: decision.nextPending,
    };
  }
  if (decision.type === "join") {
    return runJoin(input, decision);
  }
  return enqueueDecision(input, decision);
}

async function runJoin(
  input: HandleDmInput,
  decision: Extract<Decision, { type: "join" }>,
): Promise<HandleDmResult> {
  if (!decision.presence) {
    if (input.leaveVoiceKeepQueue) await input.leaveVoiceKeepQueue();
    else await input.player.leaveVoiceKeepQueue();
    return { replies: [JOIN_NOT_IN_VOICE], nextPending: null };
  }
  let outcome: "joined" | "resumed" = "joined";
  if (input.rejoinVoice) {
    outcome = await input.rejoinVoice(decision.presence);
  } else {
    const key =
      input.player.currentChannelKey() ??
      input.player
        .sessions()
        .map((presence) => channelKey(presence))
        .find((candidate) => {
          const view = input.player.view(candidate);
          return Boolean(view?.current || view?.upcoming.length);
        }) ??
      null;
    const view = key ? input.player.view(key) : null;
    if (view?.current) {
      input.player.transferTo(decision.presence);
      input.player.replay(decision.presence, view.current, view.upcoming, view.current.seekSeconds ?? 0);
      outcome = "resumed";
    } else {
      await input.player.joinIdle(decision.presence);
      outcome = "joined";
    }
  }
  return { replies: [formatJoinReply(decision.presence, outcome === "resumed")], nextPending: null };
}

function runControl(player: Player, decision: Extract<Decision, { type: "control" }>): string {
  const view = () => player.view(decision.channelKey);
  switch (decision.name) {
    case "skip": {
      const result = player.skip(decision.channelKey);
      if (result.status === "absent") return "I'm not connected to that voice channel.";
      if (result.status === "empty") return "Nothing is queued.";
      if (!result.next) clearSavedPlayback();
      return result.next ? `Skipped. Next up: ${trackLabel(result.next)}.` : "Skipped. The queue is empty.";
    }
    case "stop": {
      const result = player.stop(decision.channelKey);
      if (result !== "absent") clearSavedPlayback();
      return result === "absent" ? "I'm not connected to that voice channel." : "Stopped. The queue is cleared.";
    }
    case "leave": {
      const connected =
        player.view(decision.channelKey) !== null || player.currentChannelKey() === decision.channelKey;
      if (!connected) return "I'm not connected to that voice channel.";
      clearSavedPlayback();
      void player.leave(decision.channelKey).catch((error) => {
        console.error("[player] leave failed", error);
      });
      return "Left the voice channel.";
    }
    case "pause": {
      const result = player.pause(decision.channelKey);
      if (result === "absent") return "I'm not connected to that voice channel.";
      if (result === "empty") return "Nothing is playing.";
      if (result === "already") return "Already paused.";
      return "Paused.";
    }
    case "resume": {
      const result = player.resume(decision.channelKey);
      if (result === "absent") return "I'm not connected to that voice channel.";
      if (result === "empty") return "Nothing is queued.";
      if (result === "already") return "Already playing.";
      return "Resumed.";
    }
    case "queue": {
      const snapshot = view();
      if (!snapshot) return "Nothing is queued.";
      return formatQueue(snapshot.presence, snapshot.current, snapshot.upcoming, snapshot.paused);
    }
    case "remove": {
      const positions = decision.positions ?? [];
      if (positions.length === 0) {
        return "Send remove followed by the queue number, like remove 2. Send queue to see the numbers.";
      }
      const result = player.removePositions(decision.channelKey, positions);
      if (result.status === "absent") return "I'm not connected to that voice channel.";
      if (result.status === "empty") return "Nothing is queued.";
      const lines: string[] = [];
      if (result.removed.length === 1) {
        const item = result.removed[0]!;
        lines.push(`Removed #${item.position}: ${trackLabel(item.track)}.`);
      } else if (result.removed.length > 1) {
        lines.push("Removed:");
        for (const item of result.removed) lines.push(`#${item.position}: ${trackLabel(item.track)}`);
      }
      if (result.invalid.length > 0) {
        const nums = result.invalid.map((n) => `#${n}`).join(", ");
        lines.push(result.invalid.length === 1 ? `There is no song at ${nums}.` : `There are no songs at ${nums}.`);
      }
      return lines.join("\n") || "Nothing was removed.";
    }
    default:
      return "I don't know that command.";
  }
}

async function enqueueDecision(
  input: HandleDmInput,
  decision: Extract<Decision, { type: "enqueue" }>,
): Promise<HandleDmResult> {
  if (decision.spotify && !spotifyConfigured(input.config)) {
    return {
      replies: [
        "That is a Spotify link, but Spotify credentials are not set. Send a song name instead, or set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.",
      ],
      nextPending: null,
    };
  }

  let resolved: SpotifyTrack[];
  let note: string | undefined;
  try {
    const lookup = await resolveQuery(input, decision.query, decision.spotify);
    resolved = lookup.tracks;
    note = lookup.note;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Lookup failed";
    return { replies: [`I couldn't look that up. ${message}`], nextPending: null };
  }
  if (resolved.length === 0) {
    return { replies: ["I couldn't find any tracks for that."], nextPending: null };
  }

  const tracks = resolved.map((track) => toTrack(track, input));
  const placement: RequestResult = input.player.request(decision.presence, tracks);
  if (placement.started) placement.started.announce = false;
  return {
    replies: [
      formatEnqueue({
        started: placement.started,
        queued: placement.queued,
        presence: decision.presence,
        note,
        position: placement.position,
      }),
    ],
    nextPending: null,
  };
}

async function resolveQuery(
  input: HandleDmInput,
  query: string,
  spotify: SpotifyTarget | null,
): Promise<{ tracks: SpotifyTrack[]; note?: string }> {
  if (isLikedSongsQuery(query)) {
    if (!input.spotifyUser?.hasRefreshToken()) {
      throw new Error("Your Spotify library is not signed in yet. I can only read Liked Songs after you approve the Spotify login.");
    }
    const result = await input.spotifyUser.savedTracks(input.config.maxTracks);
    const note = result.truncated
      ? `Your Liked Songs has ${result.total} tracks, so I queued the first ${result.tracks.length}.`
      : undefined;
    return { tracks: result.tracks, note };
  }
  const youtubePlaylist = detectYoutubePlaylist(query);
  if (youtubePlaylist) {
    const result = await listYoutubePlaylist(
      input.config.ytDlpPath,
      youtubePlaylist,
      input.config.maxTracks,
      undefined,
      input.ytdlpExtras ?? ytdlpExtrasFor(input.config),
      input.ytdlpFallback,
    );
    const note = result.truncated
      ? `That playlist is longer than ${input.config.maxTracks} tracks, so I queued the first ${input.config.maxTracks}.`
      : undefined;
    return {
      tracks: result.tracks.map((track) => ({
        title: track.title,
        artist: track.artist,
        searchQuery: track.searchQuery,
      })),
      note,
    };
  }
  if (spotify && input.spotify) {
    const result = await input.spotify.resolve(spotify);
    const note = result.truncated
      ? `That release is longer than ${input.config.maxTracks} tracks, so I queued the first ${input.config.maxTracks}.`
      : undefined;
    return { tracks: result.tracks, note };
  }
  if (!spotify && input.spotify && !isDirectMediaUrl(query)) {
    try {
      const found = await input.spotify.searchTrack(query);
      if (found) return { tracks: [found] };
    } catch {
      return {
        tracks: [{ title: query, artist: "", searchQuery: query }],
        note: "Spotify search failed, so I used your text as a YouTube search.",
      };
    }
  }
  return {
    tracks: [{ title: query, artist: "", searchQuery: query }],
  };
}

function toTrack(track: SpotifyTrack, input: HandleDmInput): Track {
  const direct = isDirectMediaUrl(track.searchQuery) ? track.searchQuery.trim() : null;
  return {
    title: track.title,
    artist: track.artist || null,
    searchQuery: track.searchQuery,
    directUrl: direct,
    requestedBy: input.authorId,
    replyChannelId: input.channelId,
    announce: true,
  };
}

export function sessionPresence(player: Player, key: string): VoicePresence | null {
  return player.view(key)?.presence ?? null;
}

export { NOT_IN_VOICE, channelKey };

function applyAudio(equalizer: Equalizer, band: AudioBand, adjustment: AudioAdjustment): string {
  const current = equalizer.snapshot();
  if (adjustment.mode !== "show" && band !== "eq") {
    const base = band === "bass" ? current.bassDb : band === "treble" ? current.trebleDb : current.volume;
    const next = adjustment.mode === "delta" ? base + adjustment.value : adjustment.value;
    if (band === "bass") equalizer.setBass(next);
    else if (band === "treble") equalizer.setTreble(next);
    else equalizer.setVolume(next);
  }
  return formatEqualizer(equalizer.snapshot());
}

function clearSavedPlayback(): void {
  clearNowPlaying(fileURLToPath(new URL("../data/now-playing.json", import.meta.url)));
  clearResumeState(fileURLToPath(new URL("../data/resume.json", import.meta.url)));
}
