import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { config as loadDotenv } from "dotenv";
import { readConfig, spotifyConfigured } from "./config.js";
import { Equalizer } from "./audio/equalizer.js";
import { createFailureReporter } from "./playback/failureReport.js";
import { createYoutubeFallback } from "./youtube/botCheckFallback.js";
import { createCookieFileWatcher } from "./youtube/cookieFile.js";
import { describeCookieSource, YtdlpError, ytdlpExtrasFor } from "./youtube/ytdlp.js";
import { createAudioStarter, playFile, type VoiceConnectionLike } from "./discord/audio.js";
import { GatewayVoiceCache } from "./discord/gatewayVoice.js";
import { presencesForUser } from "./discord/voiceSnapshot.js";
import {
  describeVoiceEndpoint,
  isStaleVoiceSessionError,
  judgeGateway,
  voiceBackoffMs,
} from "./discord/voiceRecovery.js";
import { handleDm } from "./handleDm.js";
import { parseDmCommand } from "./decision/commands.js";
import { Player } from "./playback/player.js";
import {
  OTHER_ACCOUNT_RESUME_LOG,
  clearResumeState,
  copyResumeAudio,
  planStartupResume,
  readResumeState,
  resumedTracks,
  writeResumeState,
  type ResumeState,
} from "./playback/resume.js";
import {
  audioStillPresent,
  clearNowPlaying,
  copyNowPlayingAudio,
  positionSeconds,
  readNowPlaying,
  writeNowPlaying,
  type NowPlayingState,
} from "./playback/nowPlaying.js";
import { fetchRecentChannelMessages, fetchRecentDms, SeenMessageIds, snowflakeTime } from "./discord/dmPoll.js";
import { needsLiveVoiceLookup, requesterInBotChannel } from "./decision/lookupPlan.js";
import { isSideChatCommand, isVoiceChatChannelType, sideChatPresence } from "./decision/sideChat.js";
import {
  installOutboundAudioMonitor,
  lastOutboundAudioPacketAt,
  outputIsSilent,
} from "./discord/outboundAudio.js";
import { chunkMessage, publicError } from "./redact.js";
import { SpotifyMetadata } from "./spotify/client.js";
import { SpotifyUserLibrary } from "./spotify/userLibrary.js";
import { channelKey, trackLabel, type PendingChoice, type Track, type VoicePresence } from "./types.js";

loadDotenv();

const require = createRequire(import.meta.url);
const { Client, Partials } = require("@trickstarcandina/discordjs-selfbot") as {
  Client: new (options?: Record<string, unknown>) => DiscordClient;
  Partials: { Channel: number };
};

interface SendableChannel {
  id: string;
  type?: number | string;
  isDMBased?: () => boolean;
  send?: (text: string) => Promise<unknown>;
}

interface IncomingMessage {
  id?: string;
  content?: string;
  system?: boolean;
  author?: { id: string; bot?: boolean } | null;
  guildId?: string | null;
  channel: SendableChannel & { guildId?: string | null; guild?: { id?: string } | null; name?: string };
}

interface DiscordClient {
  user: { id: string; username?: string; tag?: string } | null;
  guilds: {
    cache: {
      values(): Iterable<unknown>;
      get(id: string): unknown;
    };
  };
  channels: {
    cache: { get(id: string): unknown };
    fetch(id: string): Promise<unknown>;
    _add?(data: { id: string; type: number; guild_id?: string }, guild?: unknown): unknown;
  };
  voice: {
    joinChannel(
      channel: unknown,
      config?: { selfMute?: boolean; selfDeaf?: boolean; selfVideo?: boolean },
    ): Promise<VoiceConnectionLike>;
    connection: VoiceConnectionLike | null;
    onVoiceStateUpdate?(payload: Record<string, unknown>): void;
  };
  on(event: string, listener: (...args: any[]) => void): void;
  login(token: string): Promise<string>;
  ws?: {
    broadcast?(packet: unknown): unknown;
    status?: number;
    shards?: Map<number, { status?: number }>;
  };
}

const config = readConfig(process.env);
const secrets = [config.discordToken, config.spotifyClientSecret, config.spotifyClientId].filter(
  (value) => value.length > 0,
);
const equalizer = new Equalizer(fileURLToPath(new URL("../data/eq.json", import.meta.url)));

if (!config.discordToken) {
  console.error("DISCORD_TOKEN is missing. Copy .env.example to .env and put your user token there.");
  process.exit(1);
}

process.env.FFMPEG_PATH = config.ffmpegPath;
warnIfMissing(config.ffmpegPath, ["-version"], "ffmpeg");
warnIfMissing(config.ytDlpPath, ["--version"], "yt-dlp");
// YouTube bot-check fallbacks (other player clients, then automatic browser cookies). Session memory only.
const youtubeFallback = createYoutubeFallback({ autoBrowserCookies: config.ytDlpAutoBrowserCookies });
const cookieFile = createCookieFileWatcher(config.ytDlpCookiesFile);
const ytdlpExtras = ytdlpExtrasFor(config, { cookieFile, onCookieSourceChange: () => youtubeFallback.reset() });
console.log(`yt-dlp: ${describeCookieSource(ytdlpExtras())}${config.ytDlpJsRuntime ? ", Node.js for YouTube challenges" : ""}.`);
console.log(
  `yt-dlp: bot-check fallbacks on (other player clients${config.ytDlpAutoBrowserCookies ? ", automatic browser cookies" : ""}).`,
);

const spotify = spotifyConfigured(config)
  ? new SpotifyMetadata({
      clientId: config.spotifyClientId,
      clientSecret: config.spotifyClientSecret,
      market: config.spotifyMarket,
      maxTracks: config.maxTracks,
    })
  : null;
const spotifyUser = spotifyConfigured(config)
  ? new SpotifyUserLibrary({
      clientId: config.spotifyClientId,
      clientSecret: config.spotifyClientSecret,
      tokenPath: fileURLToPath(new URL("../data/spotify-user.json", import.meta.url)),
    })
  : null;

const client = new Client({ partials: [Partials.Channel] });
const seenMessages = new SeenMessageIds();
const nowPlayingPath = fileURLToPath(new URL("../data/now-playing.json", import.meta.url));
const nowPlayingAudioPath = fileURLToPath(new URL("../data/now-playing-audio", import.meta.url));
const resumePath = fileURLToPath(new URL("../data/resume.json", import.meta.url));
const resumeAudioPath = fileURLToPath(new URL("../data/resume-audio", import.meta.url));
let recoveringVoice = false;
let voiceJoinsInFlight = 0;
let voiceFailureStreak = 0;
let staleVoiceSession = false;
let lastVoiceErrorAt = 0;
let currentVoiceEndpoint = "none";
let voiceRecoveryFailures = 0;
const VOICE_JOIN_ATTEMPTS = 4;
const VOICE_JOIN_TIMEOUT_MS = 30_000;
const processStartedAtMs = Date.now();
let lastGatewayAliveAt = Date.now();
let shardNotReadySince: number | null = null;
let gatewayReadyOnce = false;
let restartScheduled = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, reason: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(reason)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function sendRawVoiceLeave(guildId: string): Promise<void> {
  try {
    await client.ws?.broadcast?.({
      op: 4,
      d: { guild_id: guildId, channel_id: null, self_mute: false, self_deaf: false, self_video: false },
    });
  } catch (error) {
    console.error("[voice-media] raw voice leave failed", publicError(error, secrets));
  }
}

/** Exit with a code the supervisor restarts on. Playback is snapshotted to data/resume.json first. */
function scheduleSelfRestart(reason: string, code = 75): void {
  if (restartScheduled) return;
  restartScheduled = true;
  console.error(`[self-heal] restarting process: ${reason}`);
  setTimeout(() => {
    try {
      snapshotPlaybackForRestart();
    } catch (error) {
      console.error("[resume] could not save playback before self-restart", publicError(error, secrets));
    }
    process.exit(code);
  }, 3000);
}
let forceVoiceRejoin = false;
let dmPollSeeded = false;
let connection: VoiceConnectionLike | null = null;
const pending = new Map<string, PendingChoice>();

const failureReporter = createFailureReporter({
  send: (channelId, text) => {
    void notify(channelId, text);
  },
});
const player = new Player({
  idleMs: config.idleTimeoutMs,
  schedule: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
  join: async (presence) => {
    const channel = resolveChannel(presence.channelId) ?? (await fetchChannel(presence.channelId));
    if (!channel) throw new Error(`Voice channel ${presence.channelName} is not available.`);
    voiceJoinsInFlight += 1;
    try {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < VOICE_JOIN_ATTEMPTS; attempt += 1) {
        const existing = connection ?? client.voice.connection;
        const voiceWsOpen = existing?.sockets?.ws?.ws?.readyState === 1;
        const force = forceVoiceRejoin;
        forceVoiceRejoin = false;
        // A dead session (4006, TLS drops, a failed earlier attempt) cannot be
        // revived by sending the same join again: Discord keeps the old session
        // and the voice server rejects it. Do a full leave, wait, then rejoin so
        // Discord hands out a fresh session and endpoint.
        const fresh = force || staleVoiceSession || voiceFailureStreak > 0 || attempt > 0;
        const unhealthy = Boolean(existing) && (existing!.status !== 0 || !existing!.sockets?.udp || !voiceWsOpen);
        if (existing && (fresh || unhealthy)) {
          console.log(
            `[voice-media] existing connection is not carrying audio (status=${String(existing.status)} wsOpen=${voiceWsOpen} force=${force} stale=${staleVoiceSession} streak=${voiceFailureStreak} attempt=${attempt + 1}); doing a full leave and rejoin`,
          );
          // Status 4 means Discord already dropped us. A leave packet then races the
          // next join and gets delivered afterwards, killing the new connection, so
          // skip it unless the session is known to be stale.
          if (existing.status !== 4 || fresh) {
            try {
              existing.disconnect();
            } catch (error) {
              console.error("[voice-media] disconnect before rejoin failed", publicError(error, secrets));
            }
            await sleep(voiceBackoffMs(Math.max(attempt, voiceFailureStreak - 1), 2000, 10000));
          }
          connection = null;
          client.voice.connection = null;
        } else if (!existing && fresh && presence.guildId) {
          // The previous attempt failed before we got a connection object, but Discord
          // may still think we are in the channel. Leave through the gateway first.
          console.log(`[voice-media] clearing voice state before rejoin (stale=${staleVoiceSession} streak=${voiceFailureStreak} attempt=${attempt + 1})`);
          await sendRawVoiceLeave(presence.guildId);
          await sleep(voiceBackoffMs(Math.max(attempt, voiceFailureStreak - 1), 2000, 10000));
        }
        try {
          const joined = await withTimeout(
            client.voice.joinChannel(channel, {
              selfMute: false,
              selfDeaf: false,
              selfVideo: false,
            }),
            VOICE_JOIN_TIMEOUT_MS,
            "VOICE_JOIN_TIMEOUT",
          );
          connection = joined;
          joined.on?.("error", (error) => {
            const text = publicError(error, secrets);
            console.error("[voice-media] voice connection error", text);
            if (isStaleVoiceSessionError(text)) {
              staleVoiceSession = true;
              lastVoiceErrorAt = Date.now();
            }
          });
          console.log(`[voice-media] join resolved status=${String(joined.status)} udp=${Boolean(joined.sockets?.udp)} ws=${Boolean(joined.sockets?.ws)} endpoint=${currentVoiceEndpoint}`);
          voiceFailureStreak = 0;
          staleVoiceSession = false;
          return;
        } catch (error) {
          lastError = error;
          const text = publicError(error, secrets);
          voiceFailureStreak += 1;
          if (isStaleVoiceSessionError(text) || /VOICE_JOIN_TIMEOUT/.test(text)) staleVoiceSession = true;
          console.error(`[voice-media] join attempt ${attempt + 1}/${VOICE_JOIN_ATTEMPTS} failed: ${text} (endpoint=${currentVoiceEndpoint})`);
          connection = null;
          client.voice.connection = null;
          if (!staleVoiceSession) break;
        }
      }
      // Self-restart on a stale voice session is part of the audio watchdog (off by default).
      if (config.audioWatchdog && staleVoiceSession && Date.now() - processStartedAtMs > 90_000) {
        scheduleSelfRestart("voice join kept failing");
      }
      throw lastError ?? new Error("Voice join failed.");
    } finally {
      voiceJoinsInFlight -= 1;
    }
  },
  leave: async () => {
    const active = connection ?? client.voice.connection;
    connection = null;
    active?.disconnect();
  },
  start: createAudioStarter({
    binary: config.ytDlpPath,
    extras: ytdlpExtras,
    fallback: youtubeFallback,
    play: (filePath, seekSeconds) => {
      const active = connection ?? client.voice.connection;
      if (!active) throw new Error("Not connected to voice.");
      return playFile(active, filePath, equalizer, seekSeconds ?? 0);
    },
    onFile: (track, filePath) => {
      failureReporter.flush(track.replyChannelId);
      rememberNowPlaying(track, filePath);
    },
  }),
  onStart: (track) => {
    if (track.silent) return;
    void notify(track.replyChannelId, `Now playing ${trackLabel(track)}.`);
  },
  onError: (track, error) => {
    if (track.silent) {
      console.error(`[resume] restored track failed; not posting: ${publicError(error, secrets)}`);
      return;
    }
    const text = publicError(error, secrets);
    if (/^Paused after several tracks failed/i.test(text)) {
      failureReporter.paused(track.replyChannelId);
      return;
    }
    if (error instanceof YtdlpError) {
      failureReporter.fail({ replyChannelId: track.replyChannelId, label: trackLabel(track) }, text);
      return;
    }
    void notify(track.replyChannelId, `Couldn't play ${trackLabel(track)}. ${text}`);
  },
  onLeave: (presence) => {
    console.log(`[voice] left ${presence.guildName} / ${presence.channelName} after the queue sat empty`);
  },
});

client.on("clientReady", () => {
  gatewayReadyOnce = true;
  lastGatewayAliveAt = Date.now();
  shardNotReadySince = null;
  const user = client.user;
  console.log(`Logged in as ${user?.username ?? "unknown"} (${user?.id ?? "no id"}).`);
  console.log(
    config.allowedUserIds.length === 0
      ? "Allowlist is empty. Only this account can send commands."
      : `Allowlist has ${config.allowedUserIds.length} extra user id(s). This account is always allowed.`,
  );
  console.log(spotify ? "Spotify metadata is on." : "Spotify metadata is off. Song text goes straight to YouTube.");
  console.log(`Idle leave is ${config.idleTimeoutMs / 1000}s.`);
  console.log(
    `Audio watchdog is ${config.audioWatchdog ? "on" : "off"}. Voice chat REST poll: ${config.voiceChatPoll}. Voice states come from the gateway cache; servers are looked up only when a DM needs a voice channel.`,
  );
  // No server subscriptions and no REST guild/channel fetches at startup. Voice states for
  // every server already arrive on the gateway (READY_SUPPLEMENTAL, then passive updates).
  resumeSavedPlayback();
});

/**
 * Set once the startup resume check has run. Until then the 2s snapshot must not delete
 * data/resume.json, or a slow login would lose the saved playback before it is checked.
 */
let startupResumeChecked = false;

function resumeSavedPlayback(): void {
  startupResumeChecked = true;
  // Only restore playback saved by the account that is logged in now. A new token/account
  // is a fresh start: no rejoin, no messages, no old queue.
  const plan = planStartupResume({
    currentUserId: client.user?.id ?? null,
    resume: readSavedJson(resumePath),
    nowPlaying: readSavedJson(nowPlayingPath),
  });
  if (plan.discardResume) clearResumeState(resumePath);
  if (plan.discardNowPlaying) clearNowPlaying(nowPlayingPath);
  if (!plan.resumeFrom) {
    // One line per startup, and only when nothing from this account is being restored.
    if (plan.otherAccount) console.log(OTHER_ACCOUNT_RESUME_LOG);
    return;
  }
  const saved = plan.resumeFrom === "resume" ? readResumeState(resumePath) : resumeFromNowPlaying();
  if (!saved) return;
  clearResumeState(resumePath);
  const audioPath = saved.current.directUrl;
  if (audioPath && pathIsAbsoluteFile(audioPath)) {
    const duration = probeDuration(audioPath);
    if (duration !== null && saved.seekSeconds >= duration - 1.5) {
      if (saved.upcoming.length === 0) {
        console.log(`[resume] ${saved.current.title} had already finished; not restarting it`);
        return;
      }
      const [next, ...rest] = saved.upcoming;
      saved.current = next!;
      saved.upcoming = rest;
      saved.seekSeconds = next?.seekSeconds ?? 0;
    }
  }
  const tracks = resumedTracks(saved);
  const result = player.request(saved.presence, tracks);
  if (saved.paused) player.pause(channelKey(saved.presence));
  const seek = tracks[0]?.seekSeconds ?? 0;
  console.log(
    `[resume] continuing ${tracks[0]?.title ?? "track"} at ${seek.toFixed(1)}s in ${saved.presence.guildName} / ${saved.presence.channelName}; queued ${result.queued.length}`,
  );
}

/** Raw JSON of a saved state file, or null when it is absent or unreadable. */
function readSavedJson(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Present but unreadable: treat it as saved state with no account id.
    return {};
  }
}

function pathIsAbsoluteFile(filePath: string): boolean {
  return filePath.startsWith("/") && existsSync(filePath);
}

function resumeFromNowPlaying(): ResumeState | null {
  const saved = readNowPlaying(nowPlayingPath);
  if (!saved || !audioStillPresent(saved)) return null;
  return {
    savedByUserId: saved.savedByUserId,
    savedAt: saved.startedAt,
    seekSeconds: positionSeconds(saved, Date.now()),
    presence: saved.presence,
    current: { ...saved.current, directUrl: saved.audioPath },
    upcoming: saved.upcoming,
  };
}

function snapshotPlaybackForRestart(): void {
  const key = player.currentChannelKey() ?? player.sessions().map((presence) => channelKey(presence)).find((candidate) => {
    const candidateView = player.view(candidate);
    return Boolean(candidateView?.current || candidateView?.upcoming.length);
  }) ?? null;
  const view = key ? player.view(key) : null;
  const saved = readNowPlaying(nowPlayingPath);
  let current = view?.current ?? null;
  let upcoming = view?.upcoming ?? [];
  if (!current && upcoming.length > 0) {
    const [next, ...rest] = upcoming;
    current = next ?? null;
    upcoming = rest;
  }
  if (!current) {
    if (startupResumeChecked) clearResumeState(resumePath);
    return;
  }
  const presence = view?.presence ?? saved?.presence;
  if (!presence) return;

  let seek = current.seekSeconds ?? 0;
  let audioSource: string | null = null;
  if (saved && audioStillPresent(saved) && saved.current.title === current.title) {
    seek = positionSeconds(saved, Date.now());
    audioSource = saved.audioPath;
  } else if (current.directUrl && pathIsAbsoluteFile(current.directUrl)) {
    audioSource = current.directUrl;
  }

  let directUrl = current.directUrl;
  if (audioSource) {
    const copied = copyResumeAudio(audioSource, resumeAudioPath);
    if (copied) directUrl = copied;
  }

  const state: ResumeState = {
    savedByUserId: client.user?.id,
    savedAt: Date.now(),
    seekSeconds: seek,
    presence,
    current: { ...current, directUrl },
    upcoming,
    paused: Boolean(view?.paused),
  };
  writeResumeState(resumePath, state);
}

client.on("error", (error: unknown) => {
  console.error("[discord]", publicError(error, secrets));
});

client.on("debug", (message: unknown) => {
  const text = typeof message === "string" ? message : publicError(message, secrets);
  if (/Heartbeat acknowledged|Resum|Ready|Identif/i.test(text) && /Shard/.test(text)) lastGatewayAliveAt = Date.now();
  if (/Heartbeat acknowledged/i.test(text)) return;
  if (/voice|udp|dave|session/i.test(text)) {
    console.log(`[discord-debug] ${text}`);
  }
});

// DM channels are not in the cache unless we opt into the Channel partial,
// and the library drops messageCreate when it cannot build the channel.
// Cache the DM from the raw packet first (raw is emitted before the action).
const gatewayVoice = new GatewayVoiceCache();

client.on("raw", (packet: { t?: string | null; d?: Record<string, unknown> | null }) => {
  lastGatewayAliveAt = Date.now();
  gatewayVoice.apply(packet);
  if (packet?.t === "READY") console.log("[gateway] READY");
  if (packet?.t === "VOICE_STATE_UPDATE" || packet?.t === "VOICE_SERVER_UPDATE") {
    const data = packet.d ?? {};
    const userId = typeof data.user_id === "string" ? data.user_id : "";
    const selfId = client.user?.id ?? "";
    if (packet.t === "VOICE_SERVER_UPDATE" || (selfId && userId === selfId)) {
      const channelId = typeof data.channel_id === "string" ? data.channel_id : "";
      const guildId = typeof data.guild_id === "string" ? data.guild_id : "";
      const session = typeof data.session_id === "string" && data.session_id.length > 0;
      const endpoint = typeof data.endpoint === "string" && data.endpoint.length > 0;
      if (packet.t === "VOICE_SERVER_UPDATE" && typeof data.endpoint === "string") {
        currentVoiceEndpoint = describeVoiceEndpoint(data.endpoint);
        console.log(`[voice-media] voice server endpoint ${currentVoiceEndpoint}`);
      }
      console.log(
        `[voice-media] ${packet.t} self_mute=${String(data.self_mute)} self_deaf=${String(data.self_deaf)} mute=${String(data.mute)} deaf=${String(data.deaf)} session=${session} endpoint=${endpoint} channel=${channelId || "none"}`,
      );
      if (packet.t === "VOICE_STATE_UPDATE" && channelId && guildId) {
        const guild = client.guilds.cache.get(guildId);
        if (!client.channels.cache.get(channelId) && guild) {
          try {
            client.channels._add?.({ id: channelId, type: 2, guild_id: guildId }, guild);
            console.log(`[voice-media] cached voice channel ${channelId}`);
          } catch (error) {
            console.error("[voice-media] could not cache voice channel", publicError(error, secrets));
          }
        }
        try {
          client.voice.onVoiceStateUpdate?.(data);
          console.log("[voice-media] forwarded own voice state to the voice manager");
        } catch (error) {
          console.error("[voice-media] voice state forward failed", publicError(error, secrets));
        }
      }
    }
  }
  if (packet?.t !== "MESSAGE_CREATE") return;
  const data = packet.d ?? {};
  const channelId = typeof data.channel_id === "string" ? data.channel_id : "";
  if (!channelId) return;
  if (typeof data.guild_id === "string" && data.guild_id) {
    // Voice-channel side chat. The library can drop these, so handle the raw packet
    // (deduplicated by message id with messageCreate and the REST poll).
    const guildId = data.guild_id;
    const channelType = gatewayVoice.channelType(channelId);
    if (!isVoiceChatChannelType(channelType)) return;
    const author = data.author as { id?: string; bot?: boolean } | undefined;
    if (!author?.id || typeof data.id !== "string") return;
    void onMessage({
      id: data.id,
      content: typeof data.content === "string" ? data.content : "",
      author: { id: author.id, bot: Boolean(author.bot) },
      guildId,
      channel: { id: channelId, type: channelType },
    }).catch((error) => {
      console.error("[voice-chat] raw handler failed", publicError(error, secrets));
    });
    return;
  }
  const type = data.channel_type === 3 ? 3 : 1;
  try {
    client.channels._add?.({ id: channelId, type });
  } catch (error) {
    console.error("[dm] could not cache DM channel", publicError(error, secrets));
  }
  const author = data.author as { id?: string; bot?: boolean } | undefined;
  if (!author?.id || typeof data.id !== "string") return;
  void onMessage({
    id: data.id,
    content: typeof data.content === "string" ? data.content : "",
    author: { id: author.id, bot: Boolean(author.bot) },
    channel: { id: channelId, type },
  }).catch((error) => {
    console.error("[dm] raw handler failed", publicError(error, secrets));
  });
});

client.on("messageCreate", (message: IncomingMessage) => {
  void onMessage(message).catch((error) => {
    console.error("[dm] handler failed", publicError(error, secrets));
  });
});

try {
  await client.login(config.discordToken);
} catch (error) {
  const text = publicError(error, secrets);
  console.error("Login failed.", text);
  // 78 tells scripts/run.sh the token is rejected, so it stops instead of hammering Discord.
  process.exit(/token|401|unauthori[sz]ed|invalid/i.test(text) && !/ENOTFOUND|ECONN|ETIMEDOUT|fetch failed|TLS/i.test(text) ? 78 : 1);
}



function voiceMediaOpen(): boolean {
  const active = connection ?? client.voice.connection;
  if (!active) return false;
  const voiceWsOpen = active.sockets?.ws?.ws?.readyState === 1;
  return active.status === 0 && Boolean(active.sockets?.udp) && voiceWsOpen;
}

function rememberNowPlaying(track: Track, filePath: string): void {
  const key = player.currentChannelKey();
  const view = key ? player.view(key) : null;
  const presence = view?.presence;
  if (!presence) return;
  try {
    copyNowPlayingAudio(filePath, nowPlayingAudioPath);
  } catch (error) {
    console.error("[resume] could not copy audio for recovery", publicError(error, secrets));
    return;
  }
  const upcoming = view?.upcoming ?? [];
  const state: NowPlayingState = {
    savedByUserId: client.user?.id,
    startedAt: Date.now(),
    baseSeek: track.seekSeconds ?? 0,
    presence,
    current: { ...track, directUrl: nowPlayingAudioPath },
    upcoming,
    audioPath: nowPlayingAudioPath,
  };
  writeNowPlaying(nowPlayingPath, state);
}

function ffprobePath(): string {
  const ffmpeg = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
  if (/^ffmpeg(\.exe)?$/i.test(ffmpeg)) {
    return /\.exe$/i.test(ffmpeg) ? "ffprobe.exe" : "ffprobe";
  }
  const beside = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (_match, ext: string | undefined) => `ffprobe${ext ?? ""}`);
  return beside === ffmpeg ? "ffprobe" : beside;
}

function probeDuration(filePath: string): number | null {
  const result = spawnSync(ffprobePath(), ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const duration = Number(result.stdout.trim());
  return Number.isFinite(duration) ? duration : null;
}

async function recoverVoicePlayback(): Promise<void> {
  if (recoveringVoice || voiceJoinsInFlight > 0) return;
  const saved = readNowPlaying(nowPlayingPath);
  if (!saved || !audioStillPresent(saved)) return;
  const key = channelKey(saved.presence);
  const view = player.view(key);
  if (view?.paused || view?.halt) return;
  const seek = positionSeconds(saved, Date.now());
  const duration = probeDuration(saved.audioPath);
  if (duration !== null && seek >= duration - 1.5) {
    clearNowPlaying(nowPlayingPath);
    return;
  }
  const mediaOpen = voiceMediaOpen();
  const silentWhilePlaying =
    Boolean(view?.audioActive) &&
    Boolean(view?.current) &&
    outputIsSilent({
      now: Date.now(),
      playbackStartedAt: saved.startedAt,
      lastAudioPacketAt: lastOutboundAudioPacketAt(),
    });
  if (mediaOpen && !silentWhilePlaying) {
    voiceRecoveryFailures = 0;
    return;
  }
  recoveringVoice = true;
  voiceRecoveryFailures += 1;
  // The media socket is down or silent. If it died with a stale-session error, a plain
  // reconnect loops on a dead session, so make the join a full leave-then-rejoin.
  if (staleVoiceSession || voiceRecoveryFailures > 1) forceVoiceRejoin = true;
  try {
    if (silentWhilePlaying) {
      forceVoiceRejoin = true;
      console.log(
        `[voice-media] song is playing but no audio is going to Discord; leaving and rejoining ${saved.current.title} at ${seek.toFixed(1)}s`,
      );
    } else {
      console.log(`[voice-media] media socket is down; restarting ${saved.current.title} at ${seek.toFixed(1)}s`);
    }
    player.replay(saved.presence, { ...saved.current, directUrl: saved.audioPath }, saved.upcoming, seek);
  } catch (error) {
    forceVoiceRejoin = false;
    console.error("[voice-media] recovery failed", publicError(error, secrets));
  } finally {
    // Back off between recovery attempts: 20s, 40s, 80s, then every 2 minutes.
    const waitMs = Math.min(120_000, 20_000 * 2 ** Math.min(voiceRecoveryFailures - 1, 3));
    setTimeout(() => {
      recoveringVoice = false;
    }, waitMs).unref?.();
  }
}

function queueKeyWithPlayback(): string | null {
  return (
    player.currentChannelKey() ??
    player
      .sessions()
      .map((presence) => channelKey(presence))
      .find((candidate) => {
        const view = player.view(candidate);
        return Boolean(view?.current || view?.upcoming.length);
      }) ??
    null
  );
}

async function rejoinVoice(presence: VoicePresence): Promise<"joined" | "resumed"> {
  const key = queueKeyWithPlayback();
  const view = key ? player.view(key) : null;
  const saved = readNowPlaying(nowPlayingPath);
  const savedCurrent =
    saved && audioStillPresent(saved) ? { ...saved.current, directUrl: saved.audioPath } : null;
  const current = view?.current ?? savedCurrent;
  const upcoming = view?.upcoming ?? saved?.upcoming ?? [];

  if (current) {
    let seek = current.seekSeconds ?? 0;
    let track = { ...current };
    if (saved && audioStillPresent(saved) && saved.current.title === current.title) {
      seek = positionSeconds(saved, Date.now());
      track = { ...current, directUrl: saved.audioPath };
      const duration = probeDuration(saved.audioPath);
      if (duration !== null && seek >= duration - 1.5) {
        const [next, ...rest] = upcoming;
        forceVoiceRejoin = true;
        player.transferTo(presence);
        if (next) {
          player.replay(presence, next, rest, next.seekSeconds ?? 0);
          return "resumed";
        }
        await player.joinIdle(presence);
        return "joined";
      }
    }
    forceVoiceRejoin = true;
    player.transferTo(presence);
    player.replay(presence, track, upcoming, seek);
    return "resumed";
  }

  forceVoiceRejoin = true;
  await player.joinIdle(presence);
  return "joined";
}

async function leaveVoiceKeepQueue(): Promise<void> {
  await player.leaveVoiceKeepQueue();
}

async function pollDirectMessages(): Promise<void> {
  try {
    const messages = await fetchRecentDms(config.discordToken);
    if (!dmPollSeeded) {
      for (const message of messages) seenMessages.add(message.id);
      dmPollSeeded = true;
      console.log(`[dm] polling recent DMs; seeded ${messages.length} existing message(s)`);
      return;
    }
    for (const message of messages) {
      if (seenMessages.has(message.id)) continue;
      if (message.authorBot || message.authorId === client.user?.id) {
        seenMessages.add(message.id);
        continue;
      }
      console.log(`[dm] recovered missed message ${message.id}`);
      await onMessage({
        id: message.id,
        content: message.content,
        author: { id: message.authorId, bot: message.authorBot },
        channel: { id: message.channelId, type: 1 },
      });
    }
  } catch (error) {
    console.error("[dm] poll failed", publicError(error, secrets));
  }
}

const processStartedAt = Date.now();
const voiceChatSkipUntil = new Map<string, number>();
const voiceChatLastPoll = new Map<string, number>();
const VOICE_CHAT_ACTIVE_POLL_MS = 4000;
const VOICE_CHAT_OTHER_POLL_MS = 10000;
const VOICE_CHAT_MAX_PER_CYCLE = 4;
const VOICE_CHAT_MAX_AGE_MS = 5 * 60 * 1000;
let voiceChatPolling = false;

function voiceChatPollTargets(): Array<{ channelId: string; guildId: string; active: boolean }> {
  const targets = new Map<string, { channelId: string; guildId: string; active: boolean }>();
  if (config.voiceChatPoll === "off") return [];
  for (const presence of player.sessions()) {
    targets.set(presence.channelId, { channelId: presence.channelId, guildId: presence.guildId, active: true });
  }
  // Other servers' voice chats are never read unless VOICE_CHAT_POLL=all.
  if (config.voiceChatPoll === "all") {
    for (const item of gatewayVoice.occupiedVoiceChannels()) {
      if (!targets.has(item.channelId)) targets.set(item.channelId, { ...item, active: false });
    }
  }
  return [...targets.values()];
}

async function pollVoiceChats(): Promise<void> {
  if (voiceChatPolling || !client.user?.id) return;
  voiceChatPolling = true;
  try {
    const now = Date.now();
    const due = voiceChatPollTargets()
      .filter((target) => {
        if ((voiceChatSkipUntil.get(target.channelId) ?? 0) > now) return false;
        const interval = target.active ? VOICE_CHAT_ACTIVE_POLL_MS : VOICE_CHAT_OTHER_POLL_MS;
        return now - (voiceChatLastPoll.get(target.channelId) ?? 0) >= interval - 250;
      })
      .sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          (voiceChatLastPoll.get(a.channelId) ?? 0) - (voiceChatLastPoll.get(b.channelId) ?? 0),
      )
      .slice(0, VOICE_CHAT_MAX_PER_CYCLE);
    for (const target of due) {
      voiceChatLastPoll.set(target.channelId, Date.now());
      const result = await fetchRecentChannelMessages(config.discordToken, target.channelId);
      if ("error" in result) {
        const backoff = result.error === 429 ? (result.retryAfterMs ?? 30_000) : 5 * 60_000;
        voiceChatSkipUntil.set(target.channelId, Date.now() + backoff);
        continue;
      }
      for (const message of result.messages) {
        if (seenMessages.has(message.id)) continue;
        const created = snowflakeTime(message.id);
        // Seed: anything from before startup (or long ago) is old chat, never a command.
        if (created < processStartedAt || Date.now() - created > VOICE_CHAT_MAX_AGE_MS) {
          seenMessages.add(message.id);
          continue;
        }
        if (message.authorBot || message.authorId === client.user?.id) {
          seenMessages.add(message.id);
          continue;
        }
        console.log(`[voice-chat] recovered missed message ${message.id}`);
        await onMessage({
          id: message.id,
          content: message.content,
          author: { id: message.authorId, bot: message.authorBot },
          guildId: target.guildId,
          channel: { id: message.channelId, type: gatewayVoice.channelType(target.channelId) ?? 2 },
        });
      }
    }
  } catch (error) {
    console.error("[voice-chat] poll failed", publicError(error, secrets));
  } finally {
    voiceChatPolling = false;
  }
}

async function onMessage(message: IncomingMessage): Promise<void> {
  const author = message.author;
  if (!author || author.bot || message.system) return;
  if (author.id === client.user?.id) return;
  const dm = isDirectMessage(message.channel);
  let sideChat: VoicePresence | null = null;
  if (!dm) {
    if (!isVoiceChatChannelType(message.channel.type)) return;
    const guildId = message.guildId ?? message.channel.guildId ?? message.channel.guild?.id ?? "";
    if (!guildId) return;
    if (message.id) {
      if (seenMessages.has(message.id)) return;
      seenMessages.add(message.id);
    }
    if (!isSideChatCommand(message.content ?? "")) return;
    const guildName =
      gatewayVoice.guildName(guildId) ?? (client.guilds.cache.get(guildId) as { name?: string } | undefined)?.name;
    sideChat = sideChatPresence({
      guildId,
      channelId: message.channel.id,
      guildName,
      channelName: gatewayVoice.channelName(message.channel.id) ?? message.channel.name,
    });
    console.log(`[voice-chat] from ${author.id} in ${sideChat.guildName} / ${sideChat.channelName}: ${(message.content ?? "").slice(0, 200)}`);
  } else if (message.id) {
    if (seenMessages.has(message.id)) return;
    seenMessages.add(message.id);
  }
  if (dm) console.log(`[dm] from ${author.id}: ${(message.content ?? "").slice(0, 200)}`);
  const ownerId = client.user?.id;
  if (!ownerId) return;

  const parsed = parseDmCommand(message.content ?? "");
  let presences = sideChat ? [] : currentPresences(author.id);
  if (!sideChat) {
    // Voice states are already cached from the gateway. Look further only when someone
    // outside the bot's current voice channel needs the bot to go somewhere.
    const inBotChannel = requesterInBotChannel(
      player.sessions().map((presence) => presence.channelId),
      presences,
    );
    const kind = parsed.kind === "join" ? "join" : parsed.kind === "request" ? "request" : "other";
    if (needsLiveVoiceLookup({ kind, inBotChannel, cachedPresenceCount: presences.length })) {
      await refreshVoiceStates(author.id, kind === "join" ? 1000 : 0);
      presences = currentPresences(author.id);
    }
    if (presences.length > 0 && !inBotChannel) {
      await ensureLabels(presences).catch((error) => {
        console.error("[voice] could not load channel names", publicError(error, secrets));
      });
      presences = currentPresences(author.id);
    }
  }

  const result = await handleDm({
    authorId: author.id,
    channelId: message.channel.id,
    text: message.content ?? "",
    ownerId,
    config,
    presences,
    sessions: player.sessions(),
    pending: pending.get(author.id) ?? null,
    now: Date.now(),
    spotify,
    spotifyUser,
    player,
    equalizer,
    allowAnyone: existsSync(fileURLToPath(new URL("../data/allow-anyone", import.meta.url))),
    forcedPresence: sideChat ?? undefined,
    rejoinVoice,
    leaveVoiceKeepQueue,
    ytdlpExtras,
    ytdlpFallback: youtubeFallback,
  });

  if (sideChat) {
    // Side chat never leaves a pending server choice behind.
  } else if (result.nextPending) pending.set(author.id, result.nextPending);
  else pending.delete(author.id);

  for (const reply of result.replies) {
    await notify(message.channel.id, reply);
  }
}

async function notify(channelId: string, text: string): Promise<void> {
  for (const part of chunkMessage(text)) {
    let sent = false;
    try {
      const channel = asSendable(resolveChannel(channelId)) ?? asSendable(await fetchChannel(channelId));
      if (channel?.send) {
        await channel.send(part);
        sent = true;
      }
    } catch (error) {
      console.error("[reply] library send failed, trying REST", publicError(error, secrets));
    }
    if (sent) continue;
    try {
      const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
        method: "POST",
        headers: {
          Authorization: config.discordToken,
          "User-Agent": "Mozilla/5.0",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: part }),
      });
      if (!response.ok) {
        console.error(`[reply] REST send to ${channelId} failed: ${response.status}`);
        return;
      }
    } catch (error) {
      console.error("[reply] REST send failed", publicError(error, secrets));
      return;
    }
  }
}

function resolveChannel(id: string): unknown {
  return client.channels.cache.get(id);
}

function fetchChannel(id: string): Promise<unknown> {
  return client.channels.fetch(id);
}

function asSendable(channel: unknown): SendableChannel | null {
  if (!channel || typeof channel !== "object") return null;
  return channel as SendableChannel;
}

function isDirectMessage(channel: SendableChannel): boolean {
  if (typeof channel.isDMBased === "function") return channel.isDMBased();
  return channel.type === 1 || channel.type === 3 || channel.type === "DM" || channel.type === "GROUP_DM";
}

function warnIfMissing(binary: string, args: string[], label: string): void {
  const result = spawnSync(binary, args, { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    const setting = label === "ffmpeg" ? "FFMPEG_PATH" : "YT_DLP_PATH";
    console.warn(`${label} is not runnable (${binary}). Install it or set ${setting} before requesting a song.`);
  }
}

function currentPresences(userId: string): VoicePresence[] {
  return mergePresences(
    gatewayVoice.presencesForUser(userId),
    presencesForUser(client.guilds.cache.values(), userId),
  );
}

const subscribedGuildIds = new Set<string>();
const labelledGuildIds = new Set<string>();

/**
 * On-demand only. Subscribes to servers not yet subscribed so their live voice updates
 * reach the cache, and returns how many were newly subscribed. Never called at startup.
 */
function subscribeGuilds(): number {
  const guildIds = gatewayVoice.guildIds().filter((id) => !subscribedGuildIds.has(id));
  if (guildIds.length === 0) return 0;
  const subscriptions: Record<string, { typing: boolean; threads: boolean; activities: boolean }> = {};
  for (const guildId of guildIds) {
    subscriptions[guildId] = { typing: true, threads: true, activities: true };
  }
  const broadcast = client.ws?.broadcast;
  if (!broadcast) {
    console.error("[voice] gateway sender is unavailable; cannot subscribe to servers");
    return 0;
  }
  try {
    broadcast.call(client.ws, { op: 37, d: { subscriptions } });
    for (const guildId of guildIds) subscribedGuildIds.add(guildId);
    console.log(`[voice] looked up ${guildIds.length} server(s) for a voice request`);
    return guildIds.length;
  } catch (error) {
    console.error("[voice] could not subscribe to servers", publicError(error, secrets));
    return 0;
  }
}

/** Live lookup for someone outside the bot's channel: subscribe once, then re-read the cache. */
async function refreshVoiceStates(userId: string, minWaitMs: number): Promise<void> {
  if (subscribeGuilds() === 0) return;
  const startedAt = Date.now();
  const deadline = startedAt + 3500;
  while (Date.now() < deadline) {
    await sleep(250);
    if (Date.now() - startedAt >= minWaitMs && currentPresences(userId).length > 0) {
      console.log(`[voice] found ${userId} after a live lookup`);
      return;
    }
  }
  console.log(`[voice] still no voice channel for ${userId} after a live lookup`);
}

/**
 * Names are only needed for replies and the server picker. Fetch them for the servers the
 * requester is actually in, once each, instead of listing every server's channels.
 */
async function ensureLabels(presences: VoicePresence[]): Promise<void> {
  const need = [
    ...new Set(
      presences
        .filter(
          (presence) =>
            presence.guildId &&
            !labelledGuildIds.has(presence.guildId) &&
            (presence.channelName === "voice channel" || presence.guildName === "server"),
        )
        .map((presence) => presence.guildId),
    ),
  ];
  if (need.length === 0) return;
  const headers = { Authorization: config.discordToken, "User-Agent": "Mozilla/5.0" };
  for (const guildId of need) {
    labelledGuildIds.add(guildId);
    if (!gatewayVoice.guildName(guildId)) {
      const guildResponse = await fetch(`https://discord.com/api/v10/guilds/${guildId}`, { headers });
      if (guildResponse.ok) {
        const guild = (await guildResponse.json()) as { name?: string };
        gatewayVoice.rememberGuildName(guildId, guild.name ?? "");
      }
    }
    const channelResponse = await fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, { headers });
    if (!channelResponse.ok) continue;
    const channels = (await channelResponse.json()) as Array<{ id?: string; name?: string; type?: number }>;
    for (const channel of channels) {
      if (!channel.id) continue;
      gatewayVoice.rememberChannel(channel.id, channel.name ?? "", channel.type);
    }
  }
}

function mergePresences(primary: VoicePresence[], secondary: VoicePresence[]): VoicePresence[] {
  const seen = new Set<string>();
  const merged: VoicePresence[] = [];
  for (const presence of [...primary, ...secondary]) {
    const key = `${presence.guildId}:${presence.channelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(presence);
  }
  return merged;
}

setInterval(() => {
  void pollVoiceChats();
}, 4000).unref?.();

// Audio watchdog (AUDIO_WATCHDOG=1): checks every 5s that the voice media socket is open and
// audio packets are leaving, and restarts playback with a leave/rejoin when they are not.
// Off by default; `join` is the manual reconnect.
if (config.audioWatchdog) {
  installOutboundAudioMonitor();
  setInterval(() => {
    void recoverVoicePlayback();
  }, 5000).unref?.();
}

// Gateway watchdog (always on, local only: reads the shard status and the time of the last gateway
// event or heartbeat ack, never calls Discord). @discordjs/ws reconnects on its own, but a socket can go zombie (no
// heartbeat acks, no events) or get stuck re-identifying. Exit with a restartable code so
// scripts/run.sh brings the process back; playback is snapshotted to data/resume.json.
setInterval(() => {
  if (!gatewayReadyOnce) return;
  const shardStatus = client.ws?.shards?.get(0)?.status ?? client.ws?.status;
  const now = Date.now();
  if (shardStatus === undefined || shardStatus === 0) shardNotReadySince = null;
  else if (shardNotReadySince === null) shardNotReadySince = now;
  const verdict = judgeGateway({
    now,
    processStartedAt: processStartedAtMs,
    lastAliveAt: lastGatewayAliveAt,
    shardStatus,
    notReadySince: shardNotReadySince,
  });
  if (verdict !== "ok" && verdict !== "starting") {
    scheduleSelfRestart(`gateway ${verdict} (shard status=${String(shardStatus)}, silent ${Math.round((now - lastGatewayAliveAt) / 1000)}s)`);
  }
}, 15_000).unref?.();

client.on("shardDisconnect", (event: { code?: number } | undefined) => {
  const code = event?.code;
  console.error(`[gateway] shard disconnected for good (close code ${String(code)})`);
  // 4004 = authentication failed. Tell the supervisor not to retry.
  scheduleSelfRestart(`shard disconnect ${String(code)}`, code === 4004 ? 78 : 75);
});

// The cloud box can only reach Discord voice through this proxy. Self-hosted
// machines reach those servers directly, so do not default or require it there.
// The voice library uses the proxy only when this variable is already set.
if (!process.env.SAND_EGRESS_TUNNEL_PROXY_ADDR && process.env.SAND_EGRESS_TUNNEL_ENABLED) {
  console.warn(
    "[voice-media] SAND_EGRESS_TUNNEL_PROXY_ADDR is not set; voice websockets on non-443 ports cannot leave this box without it. Start the bot with scripts/run.sh.",
  );
}

setInterval(() => {
  try {
    snapshotPlaybackForRestart();
  } catch (error) {
    console.error("[resume] could not save playback for restart", publicError(error, secrets));
  }
}, 2000).unref?.();

let shuttingDown = false;
function shutdownForRestart(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    snapshotPlaybackForRestart();
    console.log(`[resume] saved playback before ${signal}`);
  } catch (error) {
    console.error("[resume] could not save playback before shutdown", publicError(error, secrets));
  }
  process.exit(0);
}

process.on("SIGTERM", () => shutdownForRestart("SIGTERM"));
process.on("SIGINT", () => shutdownForRestart("SIGINT"));

