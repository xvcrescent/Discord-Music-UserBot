import { fileURLToPath } from "node:url";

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
  ytDlpPath: string;
  /** Netscape cookies file for yt-dlp (data/youtube-cookies.txt). Used only when the file exists. */
  ytDlpCookiesFile: string;
  /** Browser name for yt-dlp --cookies-from-browser (YTDLP_COOKIES_FROM_BROWSER). Empty means none. */
  ytDlpCookiesFromBrowser: string;
  /** Tell yt-dlp to use this bot's Node.js to solve YouTube challenges. On unless YTDLP_JS_RUNTIME=off. */
  ytDlpJsRuntime: boolean;
  /**
   * After a YouTube bot check with no cookies configured, try cookies from the browsers installed on
   * this PC (Firefox, Edge, Chrome, Brave). On unless YTDLP_AUTO_BROWSER_COOKIES=off.
   */
  ytDlpAutoBrowserCookies: boolean;
  ffmpegPath: string;
  spotifyMarket: string;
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
    ytDlpPath: env.YT_DLP_PATH?.trim() || "yt-dlp",
    ytDlpCookiesFile: fileURLToPath(new URL("../data/youtube-cookies.txt", import.meta.url)),
    ytDlpCookiesFromBrowser: env.YTDLP_COOKIES_FROM_BROWSER?.trim() ?? "",
    ytDlpJsRuntime: !/^(0|false|no|off)$/i.test(env.YTDLP_JS_RUNTIME?.trim() ?? ""),
    ytDlpAutoBrowserCookies: !/^(0|false|no|off)$/i.test(env.YTDLP_AUTO_BROWSER_COOKIES?.trim() ?? ""),
    ffmpegPath: env.FFMPEG_PATH?.trim() || "ffmpeg",
    spotifyMarket: env.SPOTIFY_MARKET?.trim() || "US",
    selfDeaf: env.SELF_DEAF?.trim().toLowerCase() === "true",
    audioWatchdog: flag(env.AUDIO_WATCHDOG),
    voiceChatPoll: voiceChatPollMode(env.VOICE_CHAT_POLL),
  };
}

export function spotifyConfigured(config: Pick<AppConfig, "spotifyClientId" | "spotifyClientSecret">): boolean {
  return config.spotifyClientId.length > 0 && config.spotifyClientSecret.length > 0;
}
