import { existsSync } from "node:fs";
import path from "node:path";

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
