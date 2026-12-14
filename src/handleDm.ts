import { spotifyConfigured, type AppConfig } from "./config.js";
import { decideIncoming, type Decision } from "./decision/incoming.js";
import { isOtherLink } from "./decision/spotifyUrl.js";
import { DENY_TEXT, formatJoinReply, JOIN_NOT_IN_VOICE, NOT_IN_VOICE, OTHER_LINK } from "./decision/replies.js";
import { joinSpamStartText, type JoinSpamControl } from "./playback/joinSpam.js";
import { parseDmCommand } from "./decision/commands.js";
import type { SpotifyPlayer, SpotifyRequest } from "./playback/spotifyPlayer.js";
import { REMOVE_UNSUPPORTED } from "./playback/spotifyPlayer.js";
import { formatEqualizer, type Equalizer } from "./audio/equalizer.js";
import type { AudioAdjustment, AudioBand } from "./decision/commands.js";
import { spotifyTrackLabel, type SpotifyMetadata } from "./spotify/client.js";
import { isLikedSongsQuery } from "./decision/likedSongs.js";
import type { SpotifyUserLibrary } from "./spotify/userLibrary.js";
import { channelKey, spotifyUri, type PendingChoice, type SpotifyTarget, type VoicePresence } from "./types.js";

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
  player: SpotifyPlayer;
  equalizer: Equalizer;
  allowAnyone?: boolean;
  forcedPresence?: VoicePresence;
  /** "join spam": rejoin the requester until the bot stays 5 seconds. Replies go to this chat. */
  joinSpam?: JoinSpamControl;
  /** Forget the saved voice channel so a restart does not rejoin it. */
  clearSavedPlayback?: () => void;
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
  // leave and stop also cancel join spam, even when the bot was moved out and has nothing to leave.
  let cancelledSpam = false;
  if (input.joinSpam) {
    const parsed = parseDmCommand(input.text);
    const isStopCommand = parsed.kind === "control" && (parsed.name === "leave" || parsed.name === "stop");
    const denied = decision.type === "reply" && decision.text === DENY_TEXT;
    if (isStopCommand && !denied) cancelledSpam = input.joinSpam.stop();
  }
  if (decision.type === "join-spam-stop") {
    const wasRunning = input.joinSpam?.stop() ?? false;
    return {
      replies: [wasRunning ? "Join spam stopped." : "Join spam isn't running."],
      nextPending: null,
    };
  }
  if (cancelledSpam) {
    const result = await handleDecision(input, decision);
    return { ...result, replies: [...result.replies, "Join spam stopped."] };
  }
  return handleDecision(input, decision);
}

async function handleDecision(input: HandleDmInput, decision: Decision): Promise<HandleDmResult> {
  if (decision.type === "ignore") return { replies: [], nextPending: decision.nextPending };
  if (decision.type === "join-spam-stop") return { replies: [], nextPending: null };
  if (decision.type === "reply" || decision.type === "ask") {
    return { replies: [decision.text], nextPending: decision.nextPending };
  }
  if (decision.type === "status") {
    return { replies: [input.player.status()], nextPending: decision.nextPending };
  }
  if (decision.type === "control") {
    return { replies: [await runControl(input, decision)], nextPending: decision.nextPending };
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
  if (decision.spam) {
    if (!decision.presence) return { replies: [JOIN_NOT_IN_VOICE], nextPending: null };
    input.joinSpam?.start(input.authorId, decision.presence);
    return { replies: [joinSpamStartText(decision.presence)], nextPending: null };
  }
  // An explicit plain join takes over from join spam.
  input.joinSpam?.stop();
  if (!decision.presence) {
    await input.player.leaveVoice("command");
    return { replies: [JOIN_NOT_IN_VOICE], nextPending: null };
  }
  try {
    const outcome = await input.player.rejoin(decision.presence);
    return { replies: [formatJoinReply(decision.presence, outcome === "resumed")], nextPending: null };
  } catch (error) {
    return { replies: [`I couldn't join that voice channel. ${errorText(error)}`], nextPending: null };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runControl(input: HandleDmInput, decision: Extract<Decision, { type: "control" }>): Promise<string> {
  const player = input.player;
  const here = player.currentChannelKey();
  if (decision.name !== "leave" && here !== null && here !== decision.channelKey) {
    return "I'm not connected to that voice channel.";
  }
  try {
    switch (decision.name) {
      case "skip":
        return await player.skip();
      case "previous":
        return await player.previous();
      case "stop":
        return await player.stop();
      case "leave": {
        if (here === null || here !== decision.channelKey) return "I'm not connected to that voice channel.";
        input.clearSavedPlayback?.();
        return await player.leave();
      }
      case "pause":
        return await player.pause();
      case "resume":
        return await player.resume();
      case "queue":
        return await player.queue();
      case "now":
        return await player.nowPlaying();
      case "shuffle":
        return await player.shuffle(decision.argument);
      case "repeat":
        return await player.repeat(decision.argument);
      case "remove":
        return REMOVE_UNSUPPORTED;
      default:
        return "I don't know that command.";
    }
  } catch (error) {
    return `Spotify didn't accept that. ${errorText(error)}`;
  }
}

async function enqueueDecision(
  input: HandleDmInput,
  decision: Extract<Decision, { type: "enqueue" }>,
): Promise<HandleDmResult> {
  let request: SpotifyRequest | string;
  try {
    request = await resolveRequest(input, decision.query, decision.spotify);
  } catch (error) {
    return { replies: [`I couldn't look that up. ${errorText(error)}`], nextPending: null };
  }
  if (typeof request === "string") return { replies: [request], nextPending: null };
  try {
    const reply = await input.player.request(decision.presence, request);
    return { replies: [reply], nextPending: null };
  } catch (error) {
    return { replies: [`Couldn't play ${request.label}. ${errorText(error)}`], nextPending: null };
  }
}

/** Turns a DM into Spotify URIs, or returns a reply explaining why it can't. */
export async function resolveRequest(
  input: Pick<HandleDmInput, "spotify" | "spotifyUser" | "config">,
  query: string,
  spotify: SpotifyTarget | null,
): Promise<SpotifyRequest | string> {
  if (isLikedSongsQuery(query)) {
    if (!input.spotifyUser?.hasRefreshToken()) {
      return "Liked Songs needs a one-time Spotify login. On the bot's PC run: npm run spotify:login";
    }
    const result = await input.spotifyUser.savedTracks(input.config.maxTracks);
    const uris = result.tracks.map((track) => track.uri).filter((uri) => uri.length > 0);
    if (uris.length === 0) return "Your Liked Songs list is empty.";
    const [first, ...rest] = uris;
    return {
      label: "your Liked Songs",
      startUri: first!,
      followUris: rest,
      queueUris: uris,
      note: result.truncated ? `Liked Songs has ${result.total} songs; I took the first ${uris.length}.` : undefined,
    };
  }

  if (spotify) {
    const uri = spotifyUri(spotify);
    if (spotify.kind === "track") {
      let label = "that song";
      if (input.spotify) {
        const found = await input.spotify.resolve(spotify).catch(() => null);
        const track = found?.tracks[0];
        if (track) label = spotifyTrackLabel(track);
      }
      return { label, startUri: uri, followUris: [], queueUris: [uri] };
    }
    // Albums and playlists play as a Spotify context. To queue one behind the current song,
    // its tracks have to be listed first (Web API app keys needed).
    let queueUris: string[] = [];
    let note: string | undefined;
    if (input.spotify) {
      try {
        const found = await input.spotify.resolve(spotify);
        queueUris = found.tracks.map((track) => track.uri).filter((value) => value.length > 0);
        if (found.truncated) note = `Only the first ${queueUris.length} songs are queued if something is already playing.`;
      } catch {
        queueUris = [];
      }
    }
    return { label: `that ${spotify.kind}`, startUri: uri, followUris: [], queueUris, note };
  }

  if (isOtherLink(query)) return OTHER_LINK;

  if (!input.spotify || !spotifyConfigured(input.config)) {
    return "Searching by name needs SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env. You can still send a Spotify link, or pick songs in the Spotify app.";
  }
  const found = await input.spotify.searchTrack(query);
  if (!found || !found.uri) return `I couldn't find "${query}" on Spotify.`;
  return { label: spotifyTrackLabel(found), startUri: found.uri, followUris: [], queueUris: [found.uri] };
}

export function sessionPresence(player: SpotifyPlayer, key: string): VoicePresence | null {
  const presence = player.currentPresence();
  return presence && channelKey(presence) === key ? presence : null;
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
