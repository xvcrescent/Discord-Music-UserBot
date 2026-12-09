import { readFileSync, statSync } from "node:fs";

/** What data\youtube-cookies.txt looks like to this bot. Only "ok" files are handed to yt-dlp. */
export type CookieFileStatus = "missing" | "ok" | "invalid" | "expired" | "unreadable";

export interface CookieFileReport {
  status: CookieFileStatus;
  /** True only for "ok": the file is passed to yt-dlp. */
  usable: boolean;
  /** One log line, prefixed with [cookies]. Empty for a missing file. */
  message: string;
  /** Changes whenever the file or its verdict changes. Used to reset the session memory. */
  signature: string;
}

export interface CookieFileDeps {
  /** Returns the file text, or null when the file does not exist. */
  read: (filePath: string) => { text: string; mtimeMs: number; size: number } | null;
  now: () => number;
  log: (line: string) => void;
}

const DISPLAY_NAME = "data\\youtube-cookies.txt";

/** The cookies that prove a YouTube/Google sign-in. A visitor-only export has none of these. */
const LOGIN_COOKIES = new Set([
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "LOGIN_INFO",
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
  "__Secure-1PSIDTS",
  "__Secure-3PSIDTS",
]);

const HEADER = /^#\s*(?:Netscape\s+)?HTTP Cookie File\s*$/i;

interface ParsedCookie {
  domain: string;
  name: string;
  /** Unix seconds. 0 means a session cookie. */
  expires: number;
}

/** Exposed for tests. Parses Netscape cookie text the way yt-dlp's cookie jar expects it. */
export function parseNetscapeCookies(text: string): { hasHeader: boolean; cookies: ParsedCookie[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const hasHeader = HEADER.test(lines[0]?.trim() ?? "");
  const cookies: ParsedCookie[] = [];
  for (const raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#HttpOnly_")) line = line.slice("#HttpOnly_".length);
    else if (line.startsWith("#")) continue;
    const fields = line.split("\t");
    if (fields.length !== 7) continue;
    const expires = Number(fields[4]);
    if (!Number.isFinite(expires)) continue;
    cookies.push({ domain: fields[0].trim().toLowerCase(), name: fields[5], expires });
  }
  return { hasHeader, cookies };
}

function isoDay(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** Judges the cookies file text. Pure, so it can be tested without touching the disk. */
export function inspectCookieText(text: string, nowMs: number, signature = ""): CookieFileReport {
  const { hasHeader, cookies } = parseNetscapeCookies(text);
  const fail = (status: CookieFileStatus, detail: string): CookieFileReport => ({
    status,
    usable: false,
    message: `[cookies] ${DISPLAY_NAME} is ignored: ${detail}`,
    signature: `${signature}:${status}`,
  });
  if (!hasHeader) {
    return fail(
      "invalid",
      'it is not a Netscape-format cookies.txt (the first line must be "# Netscape HTTP Cookie File"). Export it again with a "cookies.txt" browser extension, not as JSON.',
    );
  }
  const youtube = cookies.filter((c) => c.domain.endsWith("youtube.com") || c.domain.endsWith("google.com"));
  if (cookies.length === 0) return fail("invalid", "it has no cookies in it. Export it again while signed in to YouTube.");
  if (youtube.length === 0) return fail("invalid", "it has no youtube.com cookies. Export the cookies for youtube.com.");
  const nowSeconds = nowMs / 1000;
  const logins = youtube.filter((c) => LOGIN_COOKIES.has(c.name));
  if (logins.length === 0) {
    return {
      status: "ok",
      usable: true,
      message: `[cookies] using ${DISPLAY_NAME}, but it has no YouTube sign-in cookies (looks signed out), so it may not clear the bot check. Export it again while signed in to YouTube.`,
      signature: `${signature}:ok-signed-out`,
    };
  }
  const live = logins.filter((c) => c.expires === 0 || c.expires > nowSeconds);
  if (live.length === 0) {
    const latest = Math.max(...logins.map((c) => c.expires));
    return fail(
      "expired",
      `its YouTube sign-in cookies expired on ${isoDay(latest)}. Export a fresh file (sign in in a private window, open youtube.com/robots.txt, export, close the window).`,
    );
  }
  const finite = live.filter((c) => c.expires > 0).map((c) => c.expires);
  const until = finite.length > 0 ? ` Sign-in lasts until ${isoDay(Math.min(...finite))}.` : "";
  return {
    status: "ok",
    usable: true,
    message: `[cookies] using ${DISPLAY_NAME} (${youtube.length} YouTube cookies, signed in).${until}`,
    signature: `${signature}:ok`,
  };
}

export function readCookieFileFromDisk(filePath: string): { text: string; mtimeMs: number; size: number } | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    return { text: readFileSync(filePath, "utf8"), mtimeMs: info.mtimeMs, size: info.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Re-reads the cookies file only when it changes, and logs one line each time its verdict changes
 * (used, ignored and why, or gone). Cheap enough to call before every track.
 */
export function createCookieFileWatcher(
  filePath: string,
  deps: Partial<CookieFileDeps> = {},
): { check: () => CookieFileReport } {
  const read = deps.read ?? readCookieFileFromDisk;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  let cachedKey = "";
  let cachedReport: CookieFileReport | null = null;
  let lastLogged = "";
  const missing: CookieFileReport = { status: "missing", usable: false, message: "", signature: "missing" };
  return {
    check() {
      let file: ReturnType<typeof read>;
      try {
        file = read(filePath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "error";
        const report: CookieFileReport = {
          status: "unreadable",
          usable: false,
          message: `[cookies] ${DISPLAY_NAME} could not be read (${code}), so it is ignored.`,
          signature: `unreadable:${code}`,
        };
        if (lastLogged !== report.signature) log(report.message);
        lastLogged = report.signature;
        cachedKey = "";
        cachedReport = null;
        return report;
      }
      if (!file) {
        if (lastLogged && lastLogged !== "missing") log(`[cookies] ${DISPLAY_NAME} is gone.`);
        lastLogged = "missing";
        cachedKey = "";
        cachedReport = null;
        return missing;
      }
      // An unexpired file can expire later, so the verdict is recomputed at most once a minute.
      const key = `${file.mtimeMs}:${file.size}:${Math.floor(now() / 60_000)}`;
      if (key !== cachedKey || !cachedReport) {
        cachedReport = inspectCookieText(file.text, now(), `${file.mtimeMs}:${file.size}`);
        cachedKey = key;
      }
      if (lastLogged !== cachedReport.signature) log(cachedReport.message);
      lastLogged = cachedReport.signature;
      return cachedReport;
    },
  };
}
