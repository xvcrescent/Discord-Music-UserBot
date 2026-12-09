import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createYoutubeDownloader, downloadArgs, mediaTarget, type SpawnFn } from "../src/youtube/ytdlp.js";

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
