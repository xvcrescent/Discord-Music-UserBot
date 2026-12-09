import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALTERNATE_CLIENT_SETS,
  classifyFailure,
  createYoutubeFallback,
  isBotCheck,
  type Strategy,
} from "../src/youtube/botCheckFallback.js";
import { createYoutubeDownloader, listYoutubePlaylist, YtdlpError, type SpawnFn, type SpawnResult } from "../src/youtube/ytdlp.js";

const BOT = "ERROR: [youtube] abc: Sign in to confirm you\ufffdre not a bot. Use --cookies-from-browser or --cookies";
const fail = (stderr: string): SpawnResult => ({ code: 1, stdout: "", stderr });
const ok: SpawnResult = { code: 0, stdout: "", stderr: "" };
const signal = () => new AbortController().signal;

function harness(options: { browsers?: Array<"firefox" | "edge" | "chrome" | "brave">; auto?: boolean; now?: () => number } = {}) {
  const logs: string[] = [];
  const fallback = createYoutubeFallback({
    autoBrowserCookies: options.auto ?? true,
    detect: () => options.browsers ?? [],
    now: options.now,
    log: (line) => logs.push(line),
  });
  const tried: string[] = [];
  const attemptWith = (results: Record<string, SpawnResult>) => async (strategy: Strategy) => {
    tried.push(strategy.id);
    return results[strategy.id] ?? fail(BOT);
  };
  return { fallback, logs, tried, attemptWith };
}

describe("bot check detection", () => {
  it("separates the bot check from the age check and from browser problems", () => {
    expect(isBotCheck(BOT)).toBe(true);
    expect(isBotCheck("Sign in to confirm your age. This video may be inappropriate")).toBe(false);
    expect(classifyFailure(BOT)).toBe("bot-check");
    expect(classifyFailure("ERROR: Could not copy Chrome cookie database. See ...")).toBe("browser-locked");
    expect(classifyFailure("WARNING: failed to decrypt with DPAPI\n" + BOT)).toBe("browser-encrypted");
    expect(classifyFailure("ERROR: could not find firefox cookies database in C:\\x")).toBe("browser-missing");
    expect(classifyFailure("ERROR: Requested format is not available")).toBe("client");
    expect(classifyFailure("ERROR: Video unavailable. This video is private")).toBe("other");
  });
});

describe("fallback chain order", () => {
  it("runs the normal call, then two alternate client sets, then browsers in order, and stops at the first success", async () => {
    const { fallback, tried, attemptWith } = harness({ browsers: ["firefox", "edge", "chrome"] });
    const run = await fallback.run(attemptWith({ "browser:firefox": fail(BOT), "browser:edge": ok }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["base", "clients:0", "clients:1", "browser:firefox", "browser:edge"]);
    expect(run.result.code).toBe(0);
    expect(run.strategy.id).toBe("browser:edge");
  });

  it("uses alternate player clients that exist in yt-dlp 2026 and passes them as extractor args", async () => {
    expect(ALTERNATE_CLIENT_SETS).toEqual(["tv_simply,android_vr", "mweb,tv"]);
    const seen: string[][] = [];
    const { fallback } = harness();
    await fallback.run(async (s) => {
      seen.push(s.args);
      return s.id === "clients:0" ? ok : fail(BOT);
    }, { hasCookies: false, signal: signal() });
    expect(seen).toEqual([[], ["--extractor-args", "youtube:player_client=tv_simply,android_vr", "-f", "bestaudio/best[height<=480]/worst"]]);
  });

  it("does nothing special for errors that are not the bot check", async () => {
    const { fallback, tried, attemptWith, logs } = harness({ browsers: ["firefox"] });
    const run = await fallback.run(attemptWith({ base: fail("ERROR: Video unavailable. This video is private") }), {
      hasCookies: false,
      signal: signal(),
    });
    expect(tried).toEqual(["base"]);
    expect(run.exhausted).toBe(false);
    expect(fallback.snapshot().sawBotCheck).toBe(false);
    expect(logs).toEqual([]);
  });

  it("stops on a genuine video error found while falling back, without blaming that step", async () => {
    const { fallback, tried, attemptWith } = harness();
    const run = await fallback.run(attemptWith({ "clients:0": fail("ERROR: Video unavailable") }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["base", "clients:0"]);
    expect(run.exhausted).toBe(false);
    expect(fallback.snapshot().failed["clients:0"]).toBeUndefined();
  });

  it("never tries a browser when cookies are already configured", async () => {
    const { fallback, tried, attemptWith } = harness({ browsers: ["firefox"] });
    const run = await fallback.run(attemptWith({}), { hasCookies: true, signal: signal() });
    expect(tried).toEqual(["base", "clients:0", "clients:1"]);
    expect(run.exhausted).toBe(true);
  });

  it("stops when the request is cancelled", async () => {
    const { fallback, attemptWith } = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(fallback.run(attemptWith({}), { hasCookies: false, signal: controller.signal })).rejects.toThrow("cancelled");
  });
});

describe("session memory", () => {
  it("goes straight to the step that worked for later tracks, and logs which one", async () => {
    const { fallback, tried, attemptWith, logs } = harness({ browsers: ["firefox", "edge"] });
    const results = { "browser:firefox": ok };
    await fallback.run(attemptWith(results), { hasCookies: false, signal: signal() });
    expect(logs.some((line) => line.includes("Firefox cookies worked"))).toBe(true);
    tried.length = 0;
    await fallback.run(attemptWith(results), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["browser:firefox"]);
    expect(fallback.snapshot().working).toBe("browser:firefox");
  });

  it("does not retry failed steps on every track, and finds the next step when the working one stops", async () => {
    let clock = 1_000;
    const { fallback, tried, attemptWith } = harness({ browsers: ["firefox", "edge"], now: () => clock });
    await fallback.run(attemptWith({ "browser:firefox": ok }), { hasCookies: false, signal: signal() });
    tried.length = 0;
    // Firefox stops working (cookies expired); edge works. Failed steps are not retried.
    await fallback.run(attemptWith({ "browser:firefox": fail(BOT), "browser:edge": ok }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["browser:firefox", "browser:edge"]);
    tried.length = 0;
    await fallback.run(attemptWith({ "browser:edge": ok }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["browser:edge"]);
    // After the cool-down the failed steps are eligible again.
    clock += 11 * 60_000;
    tried.length = 0;
    await fallback.run(attemptWith({ "browser:edge": ok }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["browser:edge"]);
    expect(fallback.snapshot().failed).toEqual({});
  });

  it("when everything failed, later tracks only try the normal call once, not the whole chain", async () => {
    const { fallback, tried, attemptWith } = harness({ browsers: ["firefox"] });
    await fallback.run(attemptWith({}), { hasCookies: false, signal: signal() });
    expect(tried).toHaveLength(4);
    tried.length = 0;
    const second = await fallback.run(attemptWith({}), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["base"]);
    expect(second.exhausted).toBe(true);
  });

  it("forgets everything on reset (new cookies file) and starts again from the top", async () => {
    const { fallback, tried, attemptWith } = harness({ browsers: ["firefox"] });
    await fallback.run(attemptWith({ "clients:1": ok }), { hasCookies: false, signal: signal() });
    expect(fallback.snapshot().working).toBe("clients:1");
    fallback.reset();
    tried.length = 0;
    await fallback.run(attemptWith({ base: ok }), { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["base"]);
    expect(fallback.snapshot().sawBotCheck).toBe(false);
  });

  it("detects browsers lazily, only after the first bot check", async () => {
    let detections = 0;
    const fallback = createYoutubeFallback({
      autoBrowserCookies: true,
      detect: () => {
        detections += 1;
        return ["firefox"];
      },
      log: () => undefined,
    });
    await fallback.run(async () => ok, { hasCookies: false, signal: signal() });
    expect(detections).toBe(0);
    await fallback.run(async (s) => (s.id === "browser:firefox" ? ok : fail(BOT)), { hasCookies: false, signal: signal() });
    expect(detections).toBe(1);
    await fallback.run(async () => ok, { hasCookies: false, signal: signal() });
    expect(detections).toBe(1);
  });
});

describe("YTDLP_AUTO_BROWSER_COOKIES=off", () => {
  it("never looks for or tries a browser", async () => {
    let detections = 0;
    const tried: string[] = [];
    const fallback = createYoutubeFallback({
      autoBrowserCookies: false,
      detect: () => {
        detections += 1;
        return ["firefox"];
      },
      log: () => undefined,
    });
    const run = await fallback.run(async (s) => {
      tried.push(s.id);
      return fail(BOT);
    }, { hasCookies: false, signal: signal() });
    expect(tried).toEqual(["base", "clients:0", "clients:1"]);
    expect(detections).toBe(0);
    expect(run.exhausted).toBe(true);
  });
});

describe("failure message", () => {
  const exhaust = async (results: Record<string, SpawnResult>, browsers: Array<"firefox" | "edge" | "chrome" | "brave">) => {
    const h = harness({ browsers });
    await h.fallback.run(h.attemptWith(results), { hasCookies: false, signal: signal() });
    return h.fallback.failureMessage(false);
  };

  it("keeps the old message when no browser could be tried", async () => {
    expect(await exhaust({}, [])).toBe(
      "YouTube is blocking this PC as a bot. Add youtube-cookies.txt to the data folder or set YTDLP_COOKIES_FROM_BROWSER in .env, then send resume.",
    );
  });

  it("tells the user to sign in when Firefox cookies were read but did not help", async () => {
    const text = await exhaust({}, ["firefox"]);
    expect(text).toMatch(/^YouTube is blocking this PC as a bot\./);
    expect(text).toContain("sign in to YouTube in Firefox");
    expect(text.length).toBeLessThan(300);
  });

  it("explains locked or encrypted Chromium cookies and points to Firefox or the cookies file", async () => {
    const text = await exhaust(
      { "browser:edge": fail("ERROR: Could not copy Chrome cookie database."), "browser:chrome": fail("WARNING: failed to decrypt with DPAPI\n" + BOT) },
      ["edge", "chrome"],
    );
    expect(text).toContain("Couldn't read Edge/Chrome cookies");
    expect(text).toContain("Firefox");
    expect(text).toContain("youtube-cookies.txt");
    expect(text.length).toBeLessThan(300);
  });

  it("says the cookies may be stale when cookies are configured", async () => {
    const h = harness();
    await h.fallback.run(h.attemptWith({}), { hasCookies: true, signal: signal() });
    expect(h.fallback.failureMessage(true)).toContain("still blocking");
  });
});

describe("downloader with the fallback chain", () => {
  const temp = (name: string) => path.join(process.env.TMPDIR ?? "/tmp", name);

  it("retries with other player clients and then plays; later tracks go straight to the working step", async () => {
    const calls: string[][] = [];
    const spawnImpl: SpawnFn = async (_bin, args, options) => {
      calls.push([...args]);
      if (!args.includes("--extractor-args")) return fail(BOT);
      const file = path.join(options.cwd ?? temp("x"), "audio.webm");
      await writeFile(file, "audio");
      return { code: 0, stdout: `${file}\n`, stderr: "" };
    };
    const fallback = createYoutubeFallback({ autoBrowserCookies: true, detect: () => [], log: () => undefined });
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl, fallback });
    const first = await downloader.materialize("Arden Jones mr. sunshine", null, signal());
    await first.cleanup();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("youtube:player_client=tv_simply,android_vr");
    expect(calls[1].at(-1)).toBe("ytsearch1:Arden Jones mr. sunshine");
    const second = await downloader.materialize("danny G participate", null, signal());
    await second.cleanup();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("youtube:player_client=tv_simply,android_vr");
  });

  it("tries a browser's cookies as --cookies-from-browser, with warnings on so decrypt problems show", async () => {
    const calls: string[][] = [];
    const spawnImpl: SpawnFn = async (_bin, args, options) => {
      calls.push([...args]);
      if (!args.includes("--cookies-from-browser")) return fail(BOT);
      const file = path.join(options.cwd ?? temp("x"), "audio.webm");
      await writeFile(file, "audio");
      return { code: 0, stdout: `${file}\n`, stderr: "" };
    };
    const fallback = createYoutubeFallback({ autoBrowserCookies: true, detect: () => ["firefox"], log: () => undefined });
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl, fallback });
    const file = await downloader.materialize("q", null, signal());
    await file.cleanup();
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual(expect.arrayContaining(["--cookies-from-browser", "firefox"]));
    expect(calls[3]).not.toContain("--no-warnings");
    expect(calls[0]).toContain("--no-warnings");
  });

  it("shows the blocked message only when every fallback failed, as a groupable error", async () => {
    const spawnImpl: SpawnFn = async () => fail(BOT);
    const fallback = createYoutubeFallback({ autoBrowserCookies: true, detect: () => [], log: () => undefined });
    const downloader = createYoutubeDownloader({ binary: "yt-dlp", spawnImpl, fallback });
    const error = await downloader.materialize("q", null, signal()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(YtdlpError);
    expect((error as Error).message).toMatch(/^YouTube is blocking this PC as a bot\./);
  });

  it("applies the fallback to YouTube playlist lookups too", async () => {
    const calls: string[][] = [];
    const spawnImpl: SpawnFn = async (_bin, args) => {
      calls.push([...args]);
      if (!args.includes("--extractor-args")) return fail(BOT);
      return { code: 0, stdout: JSON.stringify({ entries: [{ id: "abcdefghijk", title: "Song" }] }), stderr: "" };
    };
    const fallback = createYoutubeFallback({ autoBrowserCookies: false, detect: () => [], log: () => undefined });
    const result = await listYoutubePlaylist("yt-dlp", "https://www.youtube.com/playlist?list=PL1", 5, spawnImpl, undefined, fallback);
    expect(result.tracks).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
});
