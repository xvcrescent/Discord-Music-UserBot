import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  binary: string,
  args: readonly string[],
  options: { signal: AbortSignal; cwd?: string },
) => Promise<SpawnResult>;

/** Extra yt-dlp flags that are not part of the core download command. */
export interface YtdlpExtras {
  /** --cookies / --cookies-from-browser, empty when no cookies are configured. */
  cookies: string[];
  /** --js-runtimes node:<path>, empty when disabled. */
  jsRuntime: string[];
}

export interface YtdlpExtrasConfig {
  ytDlpCookiesFile: string;
  ytDlpCookiesFromBrowser: string;
  ytDlpJsRuntime: boolean;
}

/**
 * Cookie flags. A data\youtube-cookies.txt file wins; otherwise a browser name from
 * YTDLP_COOKIES_FROM_BROWSER is used. A browser value that starts with "-" is ignored so it
 * can never be read as a separate flag.
 */
export function cookieArgs(
  cookiesFile: string,
  cookiesFromBrowser: string,
  fileExists: (filePath: string) => boolean = existsSync,
): string[] {
  const file = cookiesFile.trim();
  if (file && fileExists(file)) return ["--cookies", file];
  const browser = cookiesFromBrowser.trim();
  if (browser && !browser.startsWith("-")) return ["--cookies-from-browser", browser];
  return [];
}

/**
 * yt-dlp 2025.11.12 and later solves YouTube's challenges with an external JavaScript runtime.
 * It looks for Deno by default, so point it at the Node this bot already runs on.
 */
export function jsRuntimeArgs(nodePath: string): string[] {
  const exe = nodePath.trim();
  return exe ? ["--js-runtimes", `node:${exe}`] : [];
}

/** Builds the extras fresh on every call, so a cookies file added later is picked up. */
export function ytdlpExtrasFor(
  config: YtdlpExtrasConfig,
  options: { nodePath?: string; fileExists?: (filePath: string) => boolean } = {},
): () => YtdlpExtras {
  return () => ({
    cookies: cookieArgs(config.ytDlpCookiesFile, config.ytDlpCookiesFromBrowser, options.fileExists),
    jsRuntime: config.ytDlpJsRuntime ? jsRuntimeArgs(options.nodePath ?? process.execPath) : [],
  });
}

/** One line for the startup log. Never prints cookie contents. */
export function describeCookieSource(extras: YtdlpExtras): string {
  if (extras.cookies[0] === "--cookies") return "using data\\youtube-cookies.txt";
  if (extras.cookies[0] === "--cookies-from-browser") return `using cookies from ${extras.cookies[1]}`;
  return "no cookies";
}

const BOT_CHECK = /sign in to confirm/i;

/**
 * Turns raw yt-dlp output into one short sentence for a DM reply.
 * The YouTube bot check gets a fixed, actionable message; anything else is cut to its first sentence.
 */
export function summarizeYtdlpError(detail: string, cookiesConfigured = false): string {
  if (BOT_CHECK.test(detail)) {
    return cookiesConfigured
      ? "YouTube is still blocking this PC as a bot. Your cookies may have expired: sign in to YouTube again (Firefox works best), refresh data\\youtube-cookies.txt or the browser, then send resume."
      : "YouTube is blocking this PC as a bot. Add youtube-cookies.txt to the data folder or set YTDLP_COOKIES_FROM_BROWSER in .env, then send resume.";
  }
  const lines = detail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errorLine = [...lines].reverse().find((line) => /^ERROR:/i.test(line)) ?? lines.at(-1) ?? "";
  let text = errorLine
    .replace(/^ERROR:\s*/i, "")
    .replace(/^\[[^\]]+\]\s*[\w-]{3,}:\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = /^(.+?[.!?])(\s|$)/.exec(text);
  if (sentence?.[1]) text = sentence[1];
  if (text.length > 160) text = `${text.slice(0, 157).trimEnd()}...`;
  return text || "yt-dlp failed.";
}

const UNKNOWN_JS_RUNTIME_FLAG = /no such option: --js-runtimes|unrecognized arguments?: --js-runtimes/i;

/** One argv vector. The query is a single argument so it cannot add flags. */
export function downloadArgs(target: string, outputTemplate: string, extra: readonly string[] = []): string[] {
  return [
    "--no-playlist",
    "--no-warnings",
    "--no-cache-dir",
    "--no-progress",
    "--restrict-filenames",
    "-f",
    "bestaudio/best",
    "-o",
    outputTemplate,
    "--print",
    "after_move:filepath",
    ...extra,
    target,
  ];
}

export function mediaTarget(query: string, directUrl: string | null): string {
  if (directUrl) return directUrl;
  return `ytsearch1:${query}`;
}

export function createYoutubeDownloader(options: {
  binary: string;
  spawnImpl?: SpawnFn;
  extras?: () => YtdlpExtras;
}) {
  const run = options.spawnImpl ?? defaultSpawn;
  // An older yt-dlp does not know --js-runtimes. Drop it after the first rejection.
  let jsRuntimeSupported = true;
  return {
    async materialize(
      query: string,
      directUrl: string | null,
      signal: AbortSignal,
    ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
      const directory = await mkdtemp(path.join(tmpdir(), "dm-music-"));
      const cleanup = async () => {
        await rm(directory, { recursive: true, force: true });
      };
      try {
        if (directUrl && path.isAbsolute(directUrl) && (await isFile(directUrl))) {
          const copied = path.join(directory, path.basename(directUrl));
          await copyFile(directUrl, copied);
          return { filePath: copied, cleanup };
        }
        const template = path.join(directory, "audio.%(ext)s");
        const target = mediaTarget(query, directUrl);
        const extras = options.extras?.() ?? { cookies: [], jsRuntime: [] };
        const attempt = (withJs: boolean) =>
          run(
            options.binary,
            downloadArgs(target, template, [...(withJs ? extras.jsRuntime : []), ...extras.cookies]),
            { signal, cwd: directory },
          );
        let result = await attempt(jsRuntimeSupported);
        if (
          result.code !== 0 &&
          jsRuntimeSupported &&
          extras.jsRuntime.length > 0 &&
          UNKNOWN_JS_RUNTIME_FLAG.test(`${result.stderr}\n${result.stdout}`)
        ) {
          jsRuntimeSupported = false;
          console.error("[yt-dlp] this yt-dlp is too old for --js-runtimes; run start-bot again to update it");
          result = await attempt(false);
        }
        if (signal.aborted) {
          await cleanup();
          throw new Error("cancelled");
        }
        if (result.code !== 0) {
          await cleanup();
          const detail = (result.stderr || result.stdout || "yt-dlp failed").trim();
          console.error(`[yt-dlp] failed: ${detail.slice(0, 600)}`);
          throw new Error(summarizeYtdlpError(detail, extras.cookies.length > 0));
        }
        const filePath = await resolveOutput(directory, result.stdout);
        if (!filePath) {
          await cleanup();
          throw new Error("yt-dlp finished without an audio file");
        }
        return { filePath, cleanup };
      } catch (error) {
        await cleanup().catch(() => undefined);
        throw error;
      }
    },
  };
}

async function resolveOutput(directory: string, stdout: string): Promise<string | null> {
  const printed = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  if (printed && (await isFile(printed))) return printed;
  const names = await readdir(directory);
  const audio = names.find((name) => !name.endsWith(".part") && name !== ".DS_Store");
  if (!audio) return null;
  const candidate = path.join(directory, audio);
  return (await isFile(candidate)) ? candidate : null;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export function defaultSpawn(
  binary: string,
  args: readonly string[],
  options: { signal: AbortSignal; cwd?: string },
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const onAbort = () => {
      child.kill("SIGKILL");
    };
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      options.signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => {
      options.signal.removeEventListener("abort", onAbort);
      if (options.signal.aborted) {
        reject(new Error("cancelled"));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export interface YoutubePlaylistTrack {
  title: string;
  artist: string;
  searchQuery: string;
  directUrl: string;
}

export async function listYoutubePlaylist(
  binary: string,
  playlistUrl: string,
  maxTracks: number,
  spawnImpl?: SpawnFn,
  extrasProvider?: () => YtdlpExtras,
): Promise<{ tracks: YoutubePlaylistTrack[]; truncated: boolean }> {
  const extras = extrasProvider?.() ?? { cookies: [], jsRuntime: [] };
  const run = spawnImpl ?? defaultSpawn;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  timer.unref?.();
  try {
    const result = await run(
      binary,
      [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--playlist-end",
        String(maxTracks + 1),
        ...extras.jsRuntime,
        ...extras.cookies,
        playlistUrl,
      ],
      { signal: controller.signal },
    );
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || "yt-dlp failed").trim();
      console.error(`[yt-dlp] playlist failed: ${detail.slice(0, 600)}`);
      throw new Error(summarizeYtdlpError(detail, extras.cookies.length > 0));
    }
    const parsed: unknown = JSON.parse(result.stdout);
    const entries = isRecord(parsed) && Array.isArray(parsed.entries) ? parsed.entries : [];
    const tracks: YoutubePlaylistTrack[] = [];
    for (const entry of entries) {
      if (tracks.length >= maxTracks) break;
      const track = playlistEntry(entry);
      if (track) tracks.push(track);
    }
    return { tracks, truncated: entries.length > tracks.length };
  } finally {
    clearTimeout(timer);
  }
}

function playlistEntry(entry: unknown): YoutubePlaylistTrack | null {
  if (!isRecord(entry)) return null;
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  const url = typeof entry.url === "string" ? entry.url.trim() : "";
  const directUrl = url.startsWith("http") ? url : id ? `https://www.youtube.com/watch?v=${id}` : "";
  if (!title || !directUrl) return null;
  return { title, artist: "", searchQuery: directUrl, directUrl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
