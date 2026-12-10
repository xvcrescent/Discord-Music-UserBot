import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { ApiLogWriter } from "./apiLog.js";
import { installGatewayHook, installRestHook } from "./discordApiHooks.js";

// Runs before anything else in index.ts so no Discord request is missed.
loadDotenv();

const rootDir = fileURLToPath(new URL("../..", import.meta.url));

export const apiLogWriter = new ApiLogWriter({
  filePath: path.join(rootDir, "API.log"),
  rotatedPath: path.join(rootDir, "API.log.1"),
  secrets: [
    process.env.DISCORD_TOKEN ?? "",
    process.env.SPOTIFY_CLIENT_SECRET ?? "",
    process.env.SPOTIFY_SOLOIST_API_KEY ?? "",
  ].filter((value) => value.length >= 6),
});

apiLogWriter.startupMarker();
installRestHook(apiLogWriter);
installGatewayHook(apiLogWriter);

process.on("exit", () => apiLogWriter.flushSyncOnExit());
