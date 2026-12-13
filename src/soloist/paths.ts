import { existsSync } from "node:fs";
import path from "node:path";

/** Local tool file names: Windows tools are .exe files, Linux and macOS tools have no extension. */
export function soloistLocalParts(platform: NodeJS.Platform = process.platform): string[] {
  return ["tools", "soloist", platform === "win32" ? "soloist.exe" : "soloist"];
}

/**
 * A tool path from .env wins. Otherwise use the copy setup.ps1 put under tools\,
 * and fall back to the bare command name (PATH lookup).
 */
export function resolveToolPath(
  configured: string,
  rootDir: string,
  localParts: string[],
  commandName: string,
  exists: (file: string) => boolean = existsSync,
): string {
  if (configured) return path.isAbsolute(configured) ? configured : path.join(rootDir, configured);
  const local = path.join(rootDir, ...localParts);
  if (exists(local)) return local;
  return commandName;
}
