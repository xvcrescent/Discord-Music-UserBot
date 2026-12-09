import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cookieArgs,
  createYoutubeDownloader,
  describeCookieSource,
  downloadArgs,
  jsRuntimeArgs,
  listYoutubePlaylist,
  mediaTarget,
  summarizeYtdlpError,
  ytdlpExtrasFor,
  type SpawnFn,
} from "../src/youtube/ytdlp.js";

describe("yt-dlp invocation", () => {
  it("searches text and passes a direct URL through as one argument", () => {
    expect(mediaTarget("Radiohead - Creep", null)).toBe("ytsearch1:Radiohead - Creep");
    expect(mediaTarget("ignored", "https://www.youtube.com/watch?v=XFkzRNyygfk")).toBe(
      "https://www.youtube.com/watch?v=XFkzRNyygfk",
    );
    const args = downloadArgs("ytsearch1:--exec echo", "/tmp/audio.%(ext)s");
    expect(args.at(-1)).toBe("ytsearch1:--exec echo");
    expect(args).toContain("-f");
    expect(args).toContain("bestaudio/best");
    expect(args).not.toContain("--exec");
  });

  it("writes a short-lived file and deletes it on cleanup", async () => {
    const spawnImpl: SpawnFn = async (_binary, args, options) => {
      const template = args[args.indexOf("-o") + 1] ?? "";
      expect(template.endsWith(`${path.sep}audio.%(ext)s`)).toBe(true);
      expect(options.cwd && template.startsWith(options.cwd)).toBe(true);
      const filePath = template.replace("%(ext)s", "m4a");
      const { writeFile } = await import("node:fs/promises");
      await writeFile(filePath, "not-really-audio");
      return { code: 0, stdout: `${filePath}\n`, stderr: "" };
    };
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl });
    const file = await downloader.materialize("creep", null, new AbortController().signal);
    expect(await readFile(file.filePath, "utf8")).toBe("not-really-audio");
    await file.cleanup();
    await expect(stat(file.filePath)).rejects.toThrow();
  });

  it("removes the temp directory when yt-dlp fails", async () => {
    let created = "";
    const spawnImpl: SpawnFn = async (_binary, args) => {
      created = path.dirname(args[args.indexOf("-o") + 1] ?? "");
      return { code: 1, stdout: "", stderr: "ERROR: video unavailable" };
    };
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl });
    await expect(downloader.materialize("missing", null, new AbortController().signal)).rejects.toThrow(
      /video unavailable/,
    );
    await expect(stat(created)).rejects.toThrow();
  });
});

const BOT_CHECK_RAW =
  "ERROR: [youtube] Z8tvpMv9jkQ: Sign in to confirm you\ufffdre not a bot. This helps protect our community. Use --cookies-from-browser or --cookies for the authentication.";

describe("yt-dlp cookies", () => {
  const yes = () => true;
  const no = () => false;

  it("prefers the cookies file when it exists", () => {
    expect(cookieArgs("C:\\bot\\data\\youtube-cookies.txt", "firefox", yes)).toEqual([
      "--cookies",
      "C:\\bot\\data\\youtube-cookies.txt",
    ]);
  });

  it("falls back to the browser when there is no file", () => {
    expect(cookieArgs("/data/youtube-cookies.txt", "firefox", no)).toEqual(["--cookies-from-browser", "firefox"]);
    expect(cookieArgs("/data/youtube-cookies.txt", " firefox:default-release ", no)).toEqual([
      "--cookies-from-browser",
      "firefox:default-release",
    ]);
  });

  it("adds nothing when neither is set, and never lets the browser value become a flag", () => {
    expect(cookieArgs("/data/youtube-cookies.txt", "", no)).toEqual([]);
    expect(cookieArgs("", "   ", no)).toEqual([]);
    expect(cookieArgs("/data/youtube-cookies.txt", "--exec rm", no)).toEqual([]);
  });

  it("puts the extras before the target and keeps the target last", () => {
    const args = downloadArgs("ytsearch1:x", "/tmp/a.%(ext)s", ["--cookies", "/c.txt"]);
    expect(args.at(-1)).toBe("ytsearch1:x");
    expect(args.slice(-3)).toEqual(["--cookies", "/c.txt", "ytsearch1:x"]);
  });

  it("builds the extras from config on every call", () => {
    let present = false;
    const extras = ytdlpExtrasFor(
      { ytDlpCookiesFile: "/d/c.txt", ytDlpCookiesFromBrowser: "firefox", ytDlpJsRuntime: true },
      { nodePath: "C:\\bot\\tools\\node\\node.exe", fileExists: () => present },
    );
    expect(extras().cookies).toEqual(["--cookies-from-browser", "firefox"]);
    expect(extras().jsRuntime).toEqual(["--js-runtimes", "node:C:\\bot\\tools\\node\\node.exe"]);
    present = true;
    expect(extras().cookies).toEqual(["--cookies", "/d/c.txt"]);
    expect(describeCookieSource(extras())).toContain("youtube-cookies.txt");
    expect(describeCookieSource({ cookies: ["--cookies-from-browser", "edge"], jsRuntime: [] })).toContain("edge");
    expect(describeCookieSource({ cookies: [], jsRuntime: [] })).toBe("no cookies");
  });

  it("can turn the Node runtime off", () => {
    const extras = ytdlpExtrasFor(
      { ytDlpCookiesFile: "", ytDlpCookiesFromBrowser: "", ytDlpJsRuntime: false },
      { nodePath: "/usr/bin/node" },
    );
    expect(extras().jsRuntime).toEqual([]);
    expect(jsRuntimeArgs("")).toEqual([]);
  });

  it("passes the cookie and runtime flags to yt-dlp", async () => {
    let seen: readonly string[] = [];
    const spawnImpl: SpawnFn = async (_binary, args, options) => {
      seen = args;
      const template = args[args.indexOf("-o") + 1] ?? "";
      const file = template.replace("%(ext)s", "m4a");
      await writeFile(file, "x");
      void options;
      return { code: 0, stdout: `${file}\n`, stderr: "" };
    };
    const downloader = createYoutubeDownloader({
      binary: "yt-dlp",
      spawnImpl,
      extras: () => ({ cookies: ["--cookies", "/c.txt"], jsRuntime: ["--js-runtimes", "node:/n"] }),
    });
    const file = await downloader.materialize("q", null, new AbortController().signal);
    expect(seen).toContain("--cookies");
    expect(seen.slice(-5)).toEqual(["--js-runtimes", "node:/n", "--cookies", "/c.txt", "ytsearch1:q"]);
    await file.cleanup();
  });

  it("retries without --js-runtimes when yt-dlp is too old to know it", async () => {
    const calls: string[][] = [];
    const spawnImpl: SpawnFn = async (_binary, args) => {
      calls.push([...args]);
      if (args.includes("--js-runtimes")) {
        return { code: 2, stdout: "", stderr: "yt-dlp: error: no such option: --js-runtimes" };
      }
      const template = args[args.indexOf("-o") + 1] ?? "";
      const file = template.replace("%(ext)s", "m4a");
      await writeFile(file, "x");
      return { code: 0, stdout: `${file}\n`, stderr: "" };
    };
    const downloader = createYoutubeDownloader({
      binary: "yt-dlp",
      spawnImpl,
      extras: () => ({ cookies: [], jsRuntime: ["--js-runtimes", "node:/n"] }),
    });
    const signal = new AbortController().signal;
    const first = await downloader.materialize("q", null, signal);
    await first.cleanup();
    expect(calls).toHaveLength(2);
    const second = await downloader.materialize("q", null, signal);
    await second.cleanup();
    expect(calls).toHaveLength(3);
    expect(calls[2]).not.toContain("--js-runtimes");
  });
});

describe("yt-dlp error messages", () => {
  it("turns the YouTube bot check into a short fix", () => {
    const text = summarizeYtdlpError(BOT_CHECK_RAW, false);
    expect(text).toBe(
      "YouTube is blocking this PC as a bot. Add youtube-cookies.txt to the data folder or set YTDLP_COOKIES_FROM_BROWSER in .env, then send resume.",
    );
    expect(text).not.toContain("ERROR");
  });

  it("says the cookies may be stale when cookies are already in use", () => {
    const text = summarizeYtdlpError(BOT_CHECK_RAW, true);
    expect(text).toContain("still blocking");
    expect(text).toContain("send resume");
  });

  it("cuts other yt-dlp errors to one sentence", () => {
    const raw = [
      "WARNING: something noisy",
      "ERROR: [youtube] abc123XYZ_-: Video unavailable. This video is private. See the FAQ for more details.",
    ].join("\n");
    expect(summarizeYtdlpError(raw)).toBe("Video unavailable.");
    expect(summarizeYtdlpError("ERROR: unable to download video data: HTTP Error 403: Forbidden")).toBe(
      "unable to download video data: HTTP Error 403: Forbidden",
    );
    expect(summarizeYtdlpError("x".repeat(500)).length).toBeLessThanOrEqual(160);
    expect(summarizeYtdlpError("")).toBe("yt-dlp failed.");
  });

  it("uses the short message when a download fails", async () => {
    const spawnImpl: SpawnFn = async () => ({ code: 1, stdout: "", stderr: BOT_CHECK_RAW });
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl });
    await expect(downloader.materialize("q", null, new AbortController().signal)).rejects.toThrow(
      /^YouTube is blocking this PC as a bot\./,
    );
  });

  it("uses the short message when a playlist lookup fails", async () => {
    const spawnImpl: SpawnFn = async () => ({ code: 1, stdout: "", stderr: BOT_CHECK_RAW });
    await expect(
      listYoutubePlaylist("yt-dlp", "https://www.youtube.com/playlist?list=PL1", 5, spawnImpl),
    ).rejects.toThrow(/blocking this PC as a bot/);
  });
});
