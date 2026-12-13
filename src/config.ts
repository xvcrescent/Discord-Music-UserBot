import { normalizeAudioMode, normalizeSinkName, type LinuxAudioMode } from "./audio/linuxAudio.js";

export type UnauthorizedBehavior = "ignore" | "reply";

export interface AppConfig {
  discordToken: string;
  spotifyClientId: string;
  spotifyClientSecret: string;
  allowedUserIds: string[];
  unauthorized: UnauthorizedBehavior;
  idleTimeoutMs: number;
  pendingTtlMs: number;
  maxTracks: number;
  spotifyMarket: string;
  /** Spotify Soloist API key (spak_…). Secret: never logged. */
  soloistApiKey: string;
  /** soloist path (soloist.exe on Windows). Empty means tools/soloist/soloist, then PATH. */
  soloistPath: string;
  /** Windows: soloist-capture.exe path (empty means tools\\soloist-capture.exe). Linux: parec path (empty means parec from PATH). */
  capturePath: string;
  /** Name the bot shows in the Spotify app's device list. */
  soloistDeviceName: string;
  /** Soloist's own volume at startup, 0-100. The bot's `volume` command is separate. */
  soloistInitialVolume: number;
  /** Optional WASAPI endpoint ID so Soloist plays to a specific output instead of the default one. */
  soloistAudioDevice: string;
  /** Linux only. "managed" runs the bot's own PulseAudio server; "system" uses one you already run. */
  linuxAudioMode: LinuxAudioMode;
  /** Linux only. Name of the virtual output Soloist plays into and the bot records. */
  linuxAudioSink: string;
  /** Discord user whose voice channel the bot joins when Spotify starts on it. Empty: first ALLOWED_USER_IDS entry. */
  followUserId: string;
  selfDeaf: boolean;
  /** Audio-health polling and auto-recovery (media socket / silent output checks). Off by default. */
  audioWatchdog: boolean;
  /** Which voice-channel side chats the REST fallback poll reads: none, only the channel the bot is in, or every occupied channel. */
  voiceChatPoll: VoiceChatPollMode;
}

export type VoiceChatPollMode = "off" | "active" | "all";

function flag(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

function voiceChatPollMode(value: string | undefined): VoiceChatPollMode {
  const mode = value?.trim().toLowerCase();
  if (mode === "off" || mode === "0" || mode === "false" || mode === "none") return "off";
  if (mode === "all") return "all";
  return "active";
}

export function parseIdList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\s,]+/)
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .filter((part) => part.length > 0);
}

function integerSetting(value: string | undefined, fallback: number, min: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.floor(parsed));
}

export function readConfig(env: NodeJS.ProcessEnv): AppConfig {
  const unauthorized = env.UNAUTHORIZED_BEHAVIOR?.trim().toLowerCase();
  return {
    discordToken: env.DISCORD_TOKEN?.trim() ?? "",
    spotifyClientId: env.SPOTIFY_CLIENT_ID?.trim() ?? "",
    spotifyClientSecret: env.SPOTIFY_CLIENT_SECRET?.trim() ?? "",
    allowedUserIds: parseIdList(env.ALLOWED_USER_IDS),
    unauthorized: unauthorized === "reply" ? "reply" : "ignore",
    idleTimeoutMs: integerSetting(env.IDLE_TIMEOUT_SECONDS, 180, 0) * 1000,
    pendingTtlMs: integerSetting(env.DISAMBIGUATION_TIMEOUT_SECONDS, 120, 1) * 1000,
    maxTracks: integerSetting(env.MAX_TRACKS, 50, 1),
    spotifyMarket: env.SPOTIFY_MARKET?.trim() || "US",
    soloistApiKey: env.SPOTIFY_SOLOIST_API_KEY?.trim() ?? "",
    soloistPath: env.SOLOIST_PATH?.trim() ?? "",
    capturePath: env.SOLOIST_CAPTURE_PATH?.trim() ?? "",
    soloistDeviceName: env.SOLOIST_DEVICE_NAME?.trim() || "Discord Music Bot",
    soloistInitialVolume: Math.min(100, integerSetting(env.SOLOIST_INITIAL_VOLUME, 100, 0)),
    soloistAudioDevice: env.SOLOIST_AUDIO_DEVICE?.trim() ?? "",
    linuxAudioMode: normalizeAudioMode(env.LINUX_AUDIO),
    linuxAudioSink: normalizeSinkName(env.LINUX_AUDIO_SINK),
    followUserId: env.FOLLOW_USER_ID?.trim() || parseIdList(env.ALLOWED_USER_IDS)[0] || "",
    selfDeaf: env.SELF_DEAF?.trim().toLowerCase() === "true",
    audioWatchdog: flag(env.AUDIO_WATCHDOG),
    voiceChatPoll: voiceChatPollMode(env.VOICE_CHAT_POLL),
  };
}

export function spotifyConfigured(config: Pick<AppConfig, "spotifyClientId" | "spotifyClientSecret">): boolean {
  return config.spotifyClientId.length > 0 && config.spotifyClientSecret.length > 0;
}
