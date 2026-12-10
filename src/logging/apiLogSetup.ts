import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { ApiLogWriter } from "./apiLog.js";
import { installGatewayHook, installRestHook } from "./discordApiHooks.js";

// The first import in index.ts. ES modules evaluate imports in order before the importing
// module's body runs, and the selfbot library is loaded later with createRequire in that
// body, so these hooks are installed before the library can send anything.
loadDotenv();

const rootDir = fileURLToPath(new URL("../..", import.meta.url));

/** data\API.log, then %LOCALAPPDATA%\DiscordMusicBot\API.log, then the temp folder. */
export function fallbackLogPaths(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const paths = [path.join(root, "data", "API.log")];
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) paths.push(path.join(localAppData, "DiscordMusicBot", "API.log"));
  paths.push(path.join(os.tmpdir(), "DiscordMusicBot", "API.log"));
  return paths;
}

export const apiLogWriter = new ApiLogWriter({
  filePath: path.join(rootDir, "API.log"),
  fallbackPaths: fallbackLogPaths(rootDir),
  secrets: [
    process.env.DISCORD_TOKEN ?? "",
    process.env.SPOTIFY_CLIENT_SECRET ?? "",
    process.env.SPOTIFY_SOLOIST_API_KEY ?? "",
  ].filter((value) => value.length >= 6),
});

apiLogWriter.startupMarkerSync();
installRestHook(apiLogWriter);
const gatewayHook = installGatewayHook(apiLogWriter);
console.log(
  `[api-log] hooks installed: REST (undici diagnostics)=yes, gateway/voice (ws send)=${gatewayHook.installed ? "yes" : "no"}`,
);

process.on("exit", () => apiLogWriter.flushSyncOnExit());
