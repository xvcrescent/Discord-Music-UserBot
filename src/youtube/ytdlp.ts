import { spawn } from "node:child_process";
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

/** One argv vector. The query is a single argument so it cannot add flags. */
export function downloadArgs(target: string, outputTemplate: string): string[] {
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
    target,
  ];
}

export function mediaTarget(query: string, directUrl: string | null): string {
  if (directUrl) return directUrl;
  return `ytsearch1:${query}`;
}

export function createYoutubeDownloader(options: { binary: string; spawnImpl?: SpawnFn }) {
  const run = options.spawnImpl ?? defaultSpawn;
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
        const result = await run(options.binary, downloadArgs(target, template), {
          signal,
          cwd: directory,
        });
        if (signal.aborted) {
          await cleanup();
          throw new Error("cancelled");
        }
        if (result.code !== 0) {
          await cleanup();
          const detail = (result.stderr || result.stdout || "yt-dlp failed").trim();
          throw new Error(detail.split("\n").slice(-3).join(" "));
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
): Promise<{ tracks: YoutubePlaylistTrack[]; truncated: boolean }> {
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
        playlistUrl,
      ],
      { signal: controller.signal },
    );
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || "yt-dlp failed").trim();
      throw new Error(detail.split("\n").slice(-3).join(" "));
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
