import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/** Browsers tried for automatic cookies, best first. Firefox is the only one that reliably works. */
export type BrowserName = "firefox" | "edge" | "chrome" | "brave";

export const BROWSER_ORDER: readonly BrowserName[] = ["firefox", "edge", "chrome", "brave"];

export const BROWSER_LABEL: Record<BrowserName, string> = {
  firefox: "Firefox",
  edge: "Edge",
  chrome: "Chrome",
  brave: "Brave",
};

/**
 * Edge, Chrome and Brave are Chromium browsers. On Windows yt-dlp can only read their cookies when
 * the browser is completely closed (the cookie database is locked while it runs), and recent
 * versions encrypt cookies so that only the browser itself can decrypt them ("Failed to decrypt
 * with DPAPI", yt-dlp issue 10927). Firefox has neither problem.
 */
export function isChromium(browser: BrowserName): boolean {
  return browser !== "firefox";
}

export interface BrowserFs {
  exists: (filePath: string) => boolean;
  /** Names of the sub-directories of a directory. Empty when it cannot be read. */
  listDirs: (dirPath: string) => string[];
}

export const realBrowserFs: BrowserFs = {
  exists: (filePath) => existsSync(filePath),
  listDirs: (dirPath) => {
    try {
      return readdirSync(dirPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
};

/**
 * Browsers with a profile on this Windows PC, in the order they should be tried. The locations are
 * the ones yt-dlp itself reads (yt_dlp/cookies.py), so a browser listed here is one yt-dlp can find.
 * Returns an empty list off Windows; set YTDLP_COOKIES_FROM_BROWSER by hand there.
 */
export function detectBrowsers(
  env: NodeJS.ProcessEnv = process.env,
  fs: BrowserFs = realBrowserFs,
  platform: NodeJS.Platform = process.platform,
): BrowserName[] {
  if (platform !== "win32") return [];
  const win = path.win32;
  const appData = env.APPDATA?.trim() ?? "";
  const localAppData = env.LOCALAPPDATA?.trim() ?? "";
  const found: BrowserName[] = [];

  const firefoxRoots = [
    appData ? win.join(appData, "Mozilla", "Firefox", "Profiles") : "",
    // Microsoft Store build of Firefox.
    localAppData
      ? win.join(
          localAppData,
          "Packages",
          "Mozilla.Firefox_n80bbvh6b1yt2",
          "LocalCache",
          "Roaming",
          "Mozilla",
          "Firefox",
          "Profiles",
        )
      : "",
  ].filter(Boolean);
  const hasFirefox = firefoxRoots.some((root) =>
    fs.listDirs(root).some((profile) => fs.exists(win.join(root, profile, "cookies.sqlite"))),
  );
  if (hasFirefox) found.push("firefox");

  const chromiumRoots: Record<Exclude<BrowserName, "firefox">, string> = {
    edge: localAppData ? win.join(localAppData, "Microsoft", "Edge", "User Data") : "",
    chrome: localAppData ? win.join(localAppData, "Google", "Chrome", "User Data") : "",
    brave: localAppData ? win.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data") : "",
  };
  for (const browser of ["edge", "chrome", "brave"] as const) {
    const root = chromiumRoots[browser];
    if (root && fs.exists(win.join(root, "Local State"))) found.push(browser);
  }
  return BROWSER_ORDER.filter((browser) => found.includes(browser));
}
