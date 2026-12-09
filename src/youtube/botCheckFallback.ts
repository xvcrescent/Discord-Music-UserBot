import type { SpawnResult } from "./ytdlp.js";
import { BROWSER_LABEL, detectBrowsers, isChromium, type BrowserName } from "./browserCookies.js";

/**
 * YouTube's "Sign in to confirm you're not a bot" block, and what to do about it.
 *
 * Order, used only after a call hit the block (any other error behaves as before):
 *   1. the normal call,
 *   2. up to two retries with other YouTube player clients that need no cookies or PO token,
 *   3. yt-dlp --cookies-from-browser for browsers found on this PC (firefox, edge, chrome, brave),
 *      only when no cookies are configured.
 * What worked is remembered for the session so later tracks go straight to it; what failed is
 * remembered for a while so it is not retried on every track. Nothing is saved to disk.
 */

/**
 * --extractor-args youtube:player_client=<list>, checked against yt-dlp 2026.12.6
 * (yt_dlp/extractor/youtube/_base.py INNERTUBE_CLIENTS). The 2026 defaults without cookies are
 * tv_samsung and visionos, so these are different clients. Without cookies or a PO token they
 * only serve a muxed 360p stream (itag 18, about 4 MB per minute), which is fine for audio.
 * Checked live without cookies: tv_simply, android_vr and mweb each return it.
 */
export const ALTERNATE_CLIENT_SETS: readonly string[] = ["tv_simply,android_vr", "mweb,tv"];

/**
 * Only for the alternate clients, which have no audio-only stream: take a small muxed one
 * instead of the biggest (an HLS 1080p stream is 90 MB for a song).
 */
const ALTERNATE_CLIENT_FORMAT = "bestaudio/best[height<=480]/worst";

const DEFAULT_COOLDOWN_MS = 10 * 60_000;

export type FailureKind =
  | "bot-check"
  | "browser-locked"
  | "browser-encrypted"
  | "browser-missing"
  | "client"
  | "other";

/** The real bot check, not the age check ("Sign in to confirm your age"). */
export function isBotCheck(text: string): boolean {
  return /not a bot|confirm you.{0,8}re not/i.test(text);
}

export function classifyFailure(text: string): FailureKind {
  if (/could not copy .{0,40}cookie database/i.test(text)) return "browser-locked";
  if (/failed to decrypt|dpapi|could not be decrypted|app.?bound/i.test(text)) return "browser-encrypted";
  if (/could not find .{0,60}cookies? database|failed to load cookies|unknown browser|unsupported browser/i.test(text)) {
    return "browser-missing";
  }
  if (isBotCheck(text)) return "bot-check";
  if (
    /requested format is not available|page needs to be reloaded|unable to extract|po token|http error 4(03|29)|sabr|no video formats|player response|nsig/i.test(
      text,
    )
  ) {
    return "client";
  }
  return "other";
}

export interface Strategy {
  id: string;
  kind: "base" | "clients" | "browser";
  label: string;
  /** Extra yt-dlp flags for this try. */
  args: string[];
  browser?: BrowserName;
}

export interface FallbackOptions {
  /** YTDLP_AUTO_BROWSER_COOKIES. False turns off step 3. */
  autoBrowserCookies: boolean;
  /** Lazy, so the disk is only looked at after the first bot check. */
  detect?: () => BrowserName[];
  now?: () => number;
  log?: (line: string) => void;
  cooldownMs?: number;
}

export interface FallbackContext {
  /** A cookies file or YTDLP_COOKIES_FROM_BROWSER is in use. No automatic browser is tried then. */
  hasCookies: boolean;
  signal: AbortSignal;
}

export interface FallbackRun {
  result: SpawnResult;
  /** True when this call hit the bot check at least once. */
  hitBotCheck: boolean;
  /** True when every step that was tried failed, and the last failure is a bot check. */
  exhausted: boolean;
  /** The strategy that produced `result`. */
  strategy: Strategy;
}

export interface YoutubeFallback {
  run: (attempt: (strategy: Strategy) => Promise<SpawnResult>, ctx: FallbackContext) => Promise<FallbackRun>;
  /** Forget everything (a new cookies file, for example). */
  reset: () => void;
  /** Short message for when every step failed. Stays under 300 characters. */
  failureMessage: (hasCookies: boolean) => string;
  snapshot: () => {
    sawBotCheck: boolean;
    working: string | null;
    failed: Record<string, string>;
    browsers: BrowserName[] | null;
  };
}

export const BASE_STRATEGY: Strategy = { id: "base", kind: "base", label: "normal", args: [] };

export function clientStrategies(): Strategy[] {
  return ALTERNATE_CLIENT_SETS.map((list, index) => ({
    id: `clients:${index}`,
    kind: "clients" as const,
    label: `player clients ${list}`,
    args: ["--extractor-args", `youtube:player_client=${list}`, "-f", ALTERNATE_CLIENT_FORMAT],
  }));
}

export function browserStrategy(browser: BrowserName): Strategy {
  return {
    id: `browser:${browser}`,
    kind: "browser",
    label: `${BROWSER_LABEL[browser]} cookies`,
    args: ["--cookies-from-browser", browser],
    browser,
  };
}

export function createYoutubeFallback(options: FallbackOptions): YoutubeFallback {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const detect = options.detect ?? (() => detectBrowsers());

  let sawBotCheck = false;
  let working: Strategy | null = null;
  let browsers: BrowserName[] | null = null;
  const failed = new Map<string, { until: number; reason: FailureKind }>();

  const detected = (): BrowserName[] => {
    if (browsers === null) {
      browsers = options.autoBrowserCookies ? detect() : [];
      if (options.autoBrowserCookies) {
        log(
          browsers.length > 0
            ? `[yt-dlp] browsers found for automatic cookies: ${browsers.map((b) => BROWSER_LABEL[b]).join(", ")}`
            : "[yt-dlp] no Firefox, Edge, Chrome or Brave profile found for automatic cookies",
        );
      }
    }
    return browsers;
  };

  const isCoolingDown = (id: string): boolean => {
    const entry = failed.get(id);
    if (!entry) return false;
    if (entry.until <= now()) {
      failed.delete(id);
      return false;
    }
    return true;
  };

  const plan = (hasCookies: boolean): Strategy[] => {
    const all: Strategy[] = [BASE_STRATEGY, ...clientStrategies()];
    // Browsers are looked for only once a bot check has been seen.
    if (sawBotCheck && options.autoBrowserCookies && !hasCookies) all.push(...detected().map(browserStrategy));
    const usable = all.filter((strategy) => !isCoolingDown(strategy.id));
    if (usable.length === 0) return [BASE_STRATEGY];
    if (working) {
      const index = usable.findIndex((strategy) => strategy.id === working?.id);
      if (index > 0) usable.unshift(...usable.splice(index, 1));
    }
    return usable;
  };

  const markFailed = (strategy: Strategy, reason: FailureKind): void => {
    failed.set(strategy.id, { until: now() + cooldownMs, reason });
    if (working?.id === strategy.id) working = null;
  };

  const markWorking = (strategy: Strategy): void => {
    if (working?.id !== strategy.id) {
      if (strategy.kind === "base") log("[yt-dlp] YouTube is accepting normal requests again");
      else log(`[yt-dlp] YouTube bot check: ${strategy.label} worked; using it for the rest of this session`);
    }
    working = strategy;
    failed.delete(strategy.id);
  };

  const describeFailure = (strategy: Strategy, kind: FailureKind): string => {
    switch (kind) {
      case "bot-check":
        return strategy.kind === "browser"
          ? `${strategy.label} read, but YouTube still blocked them (not signed in to YouTube?)`
          : "still blocked";
      case "browser-locked":
        return "cookie database is locked (close the browser completely)";
      case "browser-encrypted":
        return "cookies are encrypted by the browser and cannot be read (use Firefox or youtube-cookies.txt)";
      case "browser-missing":
        return "no usable cookie database";
      default:
        return "failed";
    }
  };

  return {
    async run(attempt, ctx) {
      const steps = plan(ctx.hasCookies);
      let hitBotCheck = false;
      let last: { result: SpawnResult; strategy: Strategy } | null = null;
      for (const strategy of steps) {
        if (ctx.signal.aborted) throw new Error("cancelled");
        const result = await attempt(strategy);
        last = { result, strategy };
        if (result.code === 0) {
          if (sawBotCheck || strategy.kind !== "base") markWorking(strategy);
          return { result, hitBotCheck, exhausted: false, strategy };
        }
        const text = `${result.stderr}\n${result.stdout}`;
        const kind = classifyFailure(text);
        if (strategy.kind === "base") {
          // Any other error behaves as it always did: no chain, no memory.
          if (kind !== "bot-check") return { result, hitBotCheck, exhausted: false, strategy };
          if (!sawBotCheck) log("[yt-dlp] YouTube bot check hit; trying other player clients and browser cookies");
          const firstTime = !sawBotCheck;
          sawBotCheck = true;
          hitBotCheck = true;
          markFailed(strategy, kind);
          if (firstTime && options.autoBrowserCookies && !ctx.hasCookies) {
            for (const extra of detected().map(browserStrategy)) {
              if (!steps.some((s) => s.id === extra.id) && !isCoolingDown(extra.id)) steps.push(extra);
            }
          }
          continue;
        }
        if (kind === "other") {
          // A genuine video error (unavailable, private, ...): not this step's fault, do not penalise it.
          return { result, hitBotCheck, exhausted: false, strategy };
        }
        if (kind === "bot-check") hitBotCheck = true;
        markFailed(strategy, kind);
        log(`[yt-dlp] ${strategy.label}: ${describeFailure(strategy, kind)}`);
      }
      if (!last) throw new Error("yt-dlp did not run");
      return { result: last.result, hitBotCheck, exhausted: hitBotCheck, strategy: last.strategy };
    },

    reset() {
      sawBotCheck = false;
      working = null;
      failed.clear();
      browsers = null;
    },

    failureMessage(hasCookies) {
      const base = "YouTube is blocking this PC as a bot.";
      if (hasCookies) {
        return "YouTube is still blocking this PC as a bot. Your cookies may have expired: sign in to YouTube again (Firefox works best), refresh data\\youtube-cookies.txt or the browser, then send resume.";
      }
      const list = browsers ?? [];
      const reasonOf = (b: BrowserName) => failed.get(`browser:${b}`)?.reason;
      const signedOut = list.filter((b) => reasonOf(b) === "bot-check");
      const unreadable = list.filter((b) => {
        const reason = reasonOf(b);
        return reason === "browser-locked" || reason === "browser-encrypted" || reason === "browser-missing";
      });
      const names = (items: BrowserName[]) => items.map((b) => BROWSER_LABEL[b]).join("/");
      if (signedOut.length === 0 && unreadable.length === 0) {
        return `${base} Add youtube-cookies.txt to the data folder or set YTDLP_COOKIES_FROM_BROWSER in .env, then send resume.`;
      }
      const parts = [base];
      if (signedOut.length > 0) {
        parts.push(`${names(signedOut)} cookies didn't help: sign in to YouTube in ${names(signedOut)}, then send resume.`);
      }
      if (unreadable.length > 0) {
        const onlyChromium = unreadable.every(isChromium);
        parts.push(
          onlyChromium
            ? `Couldn't read ${names(unreadable)} cookies (close the browser fully; newer versions lock them).`
            : `Couldn't read ${names(unreadable)} cookies.`,
        );
        if (signedOut.length === 0) {
          parts.push("Sign in to YouTube in Firefox, or add youtube-cookies.txt to the data folder, then send resume.");
        }
      }
      return parts.join(" ");
    },

    snapshot() {
      return {
        sawBotCheck,
        working: working?.id ?? null,
        failed: Object.fromEntries([...failed].map(([id, entry]) => [id, entry.reason])),
        browsers,
      };
    },
  };
}
