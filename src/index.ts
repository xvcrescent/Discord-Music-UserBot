import "./logging/apiLogSetup.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ArtworkLookup, startWebApi } from "./web/webApi.js";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { config as loadDotenv } from "dotenv";
import { readConfig, spotifyConfigured } from "./config.js";
import { Equalizer } from "./audio/equalizer.js";
import { LiveAudioBridge } from "./audio/liveBridge.js";
import type { VoiceConnectionLike } from "./discord/voiceConnection.js";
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
import { isUserAllowed } from "./decision/allowlist.js";
import { SpotifyPlayer } from "./playback/spotifyPlayer.js";
import { NowPlayingAnnouncer, type NowPlayingRecipient } from "./playback/nowPlayingAnnounce.js";
import {
  OTHER_ACCOUNT_RESUME_LOG,
  clearResumeState,
  planStartupResume,
  readResumeState,
  writeResumeState,
} from "./playback/resume.js";
import { fetchRecentChannelMessages, SeenMessageIds, snowflakeTime } from "./discord/dmPoll.js";
import { needsLiveVoiceLookup, requesterInBotChannel } from "./decision/lookupPlan.js";
import { isSideChatCommand, isVoiceChatChannelType, sideChatPresence } from "./decision/sideChat.js";
import {
  installOutboundAudioMonitor,
  installVoiceSpeakingGuard,
  lastOutboundAudioPacketAt,
  outputIsSilent,
} from "./discord/outboundAudio.js";
import { chunkMessage, publicError, redactSecrets } from "./redact.js";
import { JoinSpam } from "./playback/joinSpam.js";
import { SpotifyMetadata } from "./spotify/client.js";
import { SpotifyUserLibrary } from "./spotify/userLibrary.js";
import { SoloistDaemon } from "./soloist/daemon.js";
import { SoloistClient } from "./soloist/client.js";
import { ProcessAudioCapture } from "./soloist/capture.js";
import { resolveToolPath, soloistLocalParts } from "./soloist/paths.js";
import { ensureLinuxAudio, linuxAudioEnv, parecArgs, pulseRuntimeDir } from "./audio/linuxAudio.js";
import { channelKey, placeLabel, type PendingChoice, type VoicePresence } from "./types.js";

loadDotenv();
// Always on, not behind AUDIO_WATCHDOG: the library crashes the process when a UDP send fails.
installVoiceSpeakingGuard();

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
const secrets = [config.discordToken, config.spotifyClientSecret, config.spotifyClientId, config.soloistApiKey].filter(
  (value) => value.length > 0,
);
const equalizer = new Equalizer(fileURLToPath(new URL("../data/eq.json", import.meta.url)));
const rootDir = fileURLToPath(new URL("..", import.meta.url));

if (!config.discordToken) {
  console.error("DISCORD_TOKEN is missing. Copy .env.example to .env and put your user token there.");
  process.exit(1);
}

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

// --- Spotify Soloist: the Spotify Connect device, its control socket, and its audio ---
const isLinux = process.platform === "linux";
const soloistBinary = resolveToolPath(config.soloistPath, rootDir, soloistLocalParts(), "soloist");
// Windows records Soloist's process with a helper; Linux records the bot's virtual output with parec.
const captureBinary = isLinux
  ? config.capturePath || "parec"
  : resolveToolPath(config.capturePath, rootDir, ["tools", "soloist-capture.exe"], "soloist-capture");
const linuxAudioDir = pulseRuntimeDir(rootDir);
const linuxEnv = isLinux
  ? linuxAudioEnv({ mode: config.linuxAudioMode, runtimeDir: linuxAudioDir, sink: config.linuxAudioSink })
  : undefined;
if (!config.soloistApiKey) {
  console.warn(
    "[soloist] SPOTIFY_SOLOIST_API_KEY is not set in .env. Soloist will use a key saved earlier with setup, if there is one.",
  );
}
const soloistLog = (line: string) => console.log(`[soloist] ${redactSecrets(line, secrets)}`);
const soloistDaemon = new SoloistDaemon({
  binary: soloistBinary,
  deviceName: config.soloistDeviceName,
  dataDir: path.join(rootDir, "data", "soloist"),
  cacheDir: path.join(rootDir, "data", "soloist-cache"),
  apiKey: config.soloistApiKey,
  initialVolume: config.soloistInitialVolume,
  audioDevice: config.soloistAudioDevice,
  env: linuxEnv,
  expiredHint: isLinux
    ? "Run scripts/install-soloist.sh to download the newest build; start-bot.sh also does this on every start."
    : undefined,
  log: soloistLog,
});
const soloist = new SoloistClient({
  resolveUrl: () => soloistDaemon.wsUrl(),
  log: (line) => console.log(`[soloist-ws] ${line}`),
});
const capture = new ProcessAudioCapture({
  binary: captureBinary,
  ...(isLinux ? { args: () => parecArgs(config.linuxAudioSink), env: linuxEnv } : {}),
  log: (line) => console.log(`[capture] ${line}`),
});
if (isLinux) {
  const audio = ensureLinuxAudio({ mode: config.linuxAudioMode, runtimeDir: linuxAudioDir, sink: config.linuxAudioSink });
  console.log(`[linux-audio] ${audio.ok ? "ok" : "PROBLEM"}: ${audio.message}`);
} else if (process.platform !== "win32") {
  console.warn("[capture] Audio capture needs Windows (process loopback) or Linux (PulseAudio). Commands work, but no audio will reach Discord on this OS.");
}

const client = new Client({ partials: [Partials.Channel] });
const seenMessages = new SeenMessageIds();
const resumePath = fileURLToPath(new URL("../data/resume.json", import.meta.url));
/** Left behind by the YouTube version; never resumed here. */
const legacyNowPlayingPath = fileURLToPath(new URL("../data/now-playing.json", import.meta.url));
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
let connection: VoiceConnectionLike | null = null;
const pending = new Map<string, PendingChoice>();
/** The allowed user who sent the last command; the bot follows them when Spotify starts from the app. */
let lastCommandUserId: string | null = null;

async function joinVoice(presence: VoicePresence, options: { fresh: boolean }): Promise<void> {
  if (options.fresh) forceVoiceRejoin = true;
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
}

const bridge = new LiveAudioBridge({
  subscribe: (listener) => {
    capture.on("data", listener);
    return () => capture.off("data", listener);
  },
  createFilter: () => equalizer.createStream(),
  play: (stream) => {
    const active = connection ?? client.voice.connection;
    if (!active) throw new Error("Not connected to voice.");
    return active.playAudio(stream, { volume: false, type: "converted" });
  },
  log: (line) => console.log(`[voice-audio] ${line}`),
});

const player = new SpotifyPlayer({
  idleMs: config.idleTimeoutMs,
  soloist,
  deviceName: config.soloistDeviceName,
  join: joinVoice,
  leave: async () => {
    const active = connection ?? client.voice.connection;
    connection = null;
    active?.disconnect();
  },
  setAudio: (on) => bridge.setFlowing(on),
  restartAudio: () => bridge.restart(),
  schedule: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
  autoJoinTarget: () => autoJoinTarget(),
  onJoined: () => nowPlayingAnnouncer.onVoiceJoined(),
  onLeave: (presence, reason) => {
    console.log(`[voice] left ${placeLabel(presence)} (${reason})`);
  },
  log: (line) => console.log(`[player] ${line}`),
});

/**
 * "join spam": rejoin the requester every time this account is moved or disconnected out of
 * their voice channel, until it has stayed 5 seconds. Voice state comes from the gateway cache.
 */
const joinSpam = new JoinSpam({
  now: () => Date.now(),
  schedule: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
  userPresence: (userId, guildId) => {
    const presences = currentPresences(userId);
    return presences.find((presence) => presence.guildId === guildId) ?? (presences.length === 1 ? presences[0]! : null);
  },
  botChannelId: (guildId) => {
    const selfId = client.user?.id;
    if (!selfId) return null;
    return gatewayVoice.presencesForUser(selfId).find((presence) => presence.guildId === guildId)?.channelId ?? null;
  },
  join: async (presence, fresh) => {
    try {
      if (fresh) await player.rejoin(presence);
      else await player.reconnect(presence);
    } catch (error) {
      // Errors can carry request details; only the redacted text leaves this function.
      throw new Error(publicError(error, secrets));
    }
  },
  log: (line) => console.log(`[join-spam] ${line}`),
});

/**
 * Spotify started playing on the bot (someone picked it in the Spotify app) while the bot
 * is not in voice. Follow the person who last sent a command, else FOLLOW_USER_ID, but only
 * when the gateway cache shows them in exactly one voice channel. No REST lookups.
 */
function autoJoinTarget(): VoicePresence | null {
  const candidates = [lastCommandUserId, config.followUserId].filter((id): id is string => Boolean(id));
  for (const userId of candidates) {
    const presences = currentPresences(userId);
    if (presences.length === 1) return presences[0]!;
    if (presences.length > 1) {
      console.log(`[voice] ${userId} is in voice in ${presences.length} servers; send join to pick one`);
      return null;
    }
  }
  return null;
}

/**
 * "Now playing Artist — Song." goes to the DM of whoever last requested or controlled
 * playback (DM or voice side chat, allowed users only), else FOLLOW_USER_ID.
 */
let lastController: NowPlayingRecipient | null = null;

function nowPlayingRecipient(): NowPlayingRecipient | null {
  if (lastController) return lastController;
  if (config.followUserId) return { userId: config.followUserId, dmChannelId: null };
  return null;
}

async function sendChannelMessage(channelId: string, text: string): Promise<boolean> {
  try {
    const channel = asSendable(resolveChannel(channelId)) ?? asSendable(await fetchChannel(channelId));
    if (channel?.send) {
      await channel.send(text);
      return true;
    }
  } catch (error) {
    console.error("[now-playing] library send failed, trying REST", publicError(error, secrets));
  }
  const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      Authorization: config.discordToken,
      "User-Agent": "Mozilla/5.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ content: text }),
  });
  if (!response.ok) console.error(`[now-playing] REST send to ${channelId} failed: ${response.status}`);
  return response.ok;
}

/** Opens (or reuses) the DM with a user and posts the text there. One message, no embed. */
async function sendNowPlayingDm(recipient: NowPlayingRecipient, text: string): Promise<boolean> {
  if (recipient.dmChannelId && (await sendChannelMessage(recipient.dmChannelId, text))) return true;
  const response = await fetch("https://discord.com/api/v10/users/@me/channels", {
    method: "POST",
    headers: {
      Authorization: config.discordToken,
      "User-Agent": "Mozilla/5.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ recipient_id: recipient.userId }),
  });
  if (!response.ok) {
    console.error(`[now-playing] could not open a DM with ${recipient.userId}: ${response.status}`);
    return false;
  }
  const channel = (await response.json()) as { id?: string };
  if (!channel.id) return false;
  if (lastController?.userId === recipient.userId) lastController = { userId: recipient.userId, dmChannelId: channel.id };
  return sendChannelMessage(channel.id, text);
}

const nowPlayingAnnouncer = new NowPlayingAnnouncer({
  inVoice: () => player.currentPresence() !== null,
  discordReady: () => gatewayReadyOnce,
  recipient: nowPlayingRecipient,
  send: sendNowPlayingDm,
  log: (line) => console.log(`[now-playing] ${line}`),
});

let lastAnnouncedUri = "";
soloist.on("state", () => {
  player.onSoloistState();
  nowPlayingAnnouncer.onState(soloist.state);
  // The player records the channel after its join resolves, so check again on every update.
  nowPlayingAnnouncer.onVoiceJoined();
});
soloist.on("disconnected", () => {
  nowPlayingAnnouncer.onSoloistDisconnected();
});
soloist.on("event", (event: { type: string; item?: { uri?: string; name?: string } | null }) => {
  if (event.type === "playback_state") nowPlayingAnnouncer.notePlaybackSnapshot();
  if (event.type === "auth_state") {
    const state = soloist.state;
    console.log(
      state.loggedIn
        ? `[soloist] paired with Spotify; ${state.isActive ? "this device is active" : "waiting for the Spotify app to pick this device"}`
        : `[soloist] not paired yet: open Spotify on the same network and pick "${config.soloistDeviceName}" in the device list`,
    );
    if (state.loggedIn) resumeSpotifyIfSaved();
  }
  if (event.type === "track_changed" && event.item?.uri && event.item.uri !== lastAnnouncedUri) {
    lastAnnouncedUri = event.item.uri;
    console.log(`[soloist] now playing ${event.item.name ?? event.item.uri}`);
  }
});
soloist.on("connected", () => {
  void soloist.send({ command: "get_state" }).catch(() => undefined);
});
soloistDaemon.on("started", (pid: number | undefined) => {
  soloist.reconnectNow();
  if (pid && (process.platform === "win32" || isLinux)) capture.follow(pid);
});
soloistDaemon.on("exited", (code: number | null) => {
  capture.follow(null);
  // An expired Soloist build (exit 10) is replaced by start-bot.sh on the next start, so restart.
  if (isLinux && code === 10) scheduleSelfRestart("the Spotify Soloist build expired; start-bot.sh will download a new one");
});

client.on("clientReady", () => {
  gatewayReadyOnce = true;
  nowPlayingAnnouncer.onVoiceJoined();
  lastGatewayAliveAt = Date.now();
  shardNotReadySince = null;
  const user = client.user;
  console.log(`Logged in as ${user?.username ?? "unknown"} (${user?.id ?? "no id"}).`);
  console.log(
    config.allowedUserIds.length === 0
      ? "Allowlist is empty. Only this account can send commands."
      : `Allowlist has ${config.allowedUserIds.length} extra user id(s). This account is always allowed.`,
  );
  console.log(
    spotify
      ? "Spotify search is on."
      : "Spotify search is off (no SPOTIFY_CLIENT_ID/SECRET). Spotify links and the Spotify app still work.",
  );
  console.log(`Spotify Connect device name: ${config.soloistDeviceName}`);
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
/** Set when the saved state says Spotify was playing; used once Soloist is paired. */
let spotifyResumePending = false;

function resumeSavedPlayback(): void {
  startupResumeChecked = true;
  // Only restore playback saved by the account that is logged in now. A new token/account
  // is a fresh start: no rejoin, no messages, no old playback.
  const plan = planStartupResume({
    currentUserId: client.user?.id ?? null,
    resume: readSavedJson(resumePath),
    legacy: readSavedJson(legacyNowPlayingPath),
  });
  if (plan.discard) clearResumeState(resumePath);
  if (plan.discardLegacy) clearResumeState(legacyNowPlayingPath);
  if (!plan.resume) {
    // One line per startup, and only when nothing from this account is being restored.
    if (plan.otherAccount) console.log(OTHER_ACCOUNT_RESUME_LOG);
    return;
  }
  const saved = readResumeState(resumePath);
  clearResumeState(resumePath);
  if (!saved) return;
  // Silent: no DM and no channel message, just rejoin.
  console.log(`[resume] rejoining ${placeLabel(saved.presence)}${saved.playing ? " and resuming Spotify" : ""}`);
  spotifyResumePending = saved.playing;
  void player.ensureJoined(saved.presence).catch((error) => {
    console.error("[resume] could not rejoin voice", publicError(error, secrets));
  });
  if (soloist.state.loggedIn) resumeSpotifyIfSaved();
}

function resumeSpotifyIfSaved(): void {
  if (!spotifyResumePending) return;
  spotifyResumePending = false;
  if (player.playing()) return;
  void (async () => {
    if (!soloist.state.isActive) await soloist.send({ command: "activate" });
    await soloist.send({ command: "play" });
  })().catch((error) => {
    console.error("[resume] could not resume Spotify", publicError(error, secrets));
  });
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

function snapshotPlaybackForRestart(): void {
  const presence = player.currentPresence();
  if (!presence) {
    if (startupResumeChecked) clearResumeState(resumePath);
    return;
  }
  writeResumeState(resumePath, {
    savedByUserId: client.user?.id,
    savedAt: Date.now(),
    presence,
    playing: player.playing(),
  });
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
  if (
    packet?.t === "VOICE_STATE_UPDATE" ||
    packet?.t === "VOICE_STATE_UPDATE_BATCH" ||
    packet?.t === "PASSIVE_UPDATE_V1" ||
    packet?.t === "PASSIVE_UPDATE_V2"
  ) {
    joinSpam.notify();
  }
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

async function recoverVoicePlayback(): Promise<void> {
  if (recoveringVoice || voiceJoinsInFlight > 0) return;
  const presence = player.currentPresence();
  if (!presence || !player.playing()) return;
  const mediaOpen = voiceMediaOpen();
  const silentWhilePlaying =
    bridge.isFlowing() &&
    outputIsSilent({
      now: Date.now(),
      playbackStartedAt: audioFlowingSince,
      lastAudioPacketAt: lastOutboundAudioPacketAt(),
    });
  if (mediaOpen && !silentWhilePlaying) {
    voiceRecoveryFailures = 0;
    return;
  }
  recoveringVoice = true;
  voiceRecoveryFailures += 1;
  try {
    console.log(
      silentWhilePlaying
        ? "[voice-media] Spotify is playing but no audio is going to Discord; leaving and rejoining"
        : "[voice-media] media socket is down; rejoining",
    );
    await player.rejoin(presence);
  } catch (error) {
    console.error("[voice-media] recovery failed", publicError(error, secrets));
  } finally {
    // Back off between recovery attempts: 20s, 40s, 80s, then every 2 minutes.
    const waitMs = Math.min(120_000, 20_000 * 2 ** Math.min(voiceRecoveryFailures - 1, 3));
    setTimeout(() => {
      recoveringVoice = false;
    }, waitMs).unref?.();
  }
}

let audioFlowingSince = Date.now();
let audioWasFlowing = false;
setInterval(() => {
  const flowing = bridge.isFlowing();
  if (flowing && !audioWasFlowing) audioFlowingSince = Date.now();
  audioWasFlowing = flowing;
}, 1000).unref?.();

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
    const kind = parsed.kind === "join" || (parsed.kind === "join-spam" && parsed.action === "start") ? "join" : parsed.kind === "request" ? "request" : "other";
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

  // A song this command starts may be reported by Soloist before the reply goes out.
  const finishNowPlayingCommand = nowPlayingAnnouncer.beginCommand();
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
    joinSpam: {
      start: (userId, presence) =>
        joinSpam.begin(userId, presence, (text) => {
          void notify(message.channel.id, text);
        }),
      stop: () => joinSpam.stop(),
    },
    clearSavedPlayback: () => clearResumeState(resumePath),
  });

  // Remember who to follow when Spotify playback starts from the app (allowed users only).
  const allowedAuthor = isUserAllowed(author.id, ownerId, config.allowedUserIds, false);
  if (!sideChat && allowedAuthor) {
    lastCommandUserId = author.id;
  }
  if (allowedAuthor) {
    lastController = { userId: author.id, dmChannelId: dm ? message.channel.id : null };
  }

  if (sideChat) {
    // Side chat never leaves a pending server choice behind.
  } else if (result.nextPending) pending.set(author.id, result.nextPending);
  else pending.delete(author.id);

  for (const reply of result.replies) {
    await notify(message.channel.id, reply);
  }
  finishNowPlayingCommand(result.replies);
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

// Soloist and the capture helper are child processes. Windows does not end them with the
// bot, so stop them on every exit path (start-bot also clears leftovers before a start).
process.on("exit", () => {
  bridge.shutdown();
  capture.stop();
  soloist.stop();
  soloistDaemon.stop();
});

soloistDaemon.start();
soloist.start();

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

// Local web API for xbl.cx/music: 127.0.0.1 only, Bearer token from WEB_API_TOKEN or data/.web-api-token.
const webApi = startWebApi({
  env: process.env,
  tokenFile: path.join(rootDir, "data", ".web-api-token"),
  deps: {
    soloist,
    equalizer,
    voicePresence: () => player.currentPresence(),
    voiceMediaOpen: () => voiceMediaOpen(),
    artwork: new ArtworkLookup(),
    search: spotify,
    startedAtMs: processStartedAtMs,
    log: (line) => console.log(`[web-api] ${line}`),
  },
});
soloist.on("state", () => webApi?.notify());
