import { describe, expect, it } from "vitest";
import { detectBrowsers, isChromium, type BrowserFs } from "../src/youtube/browserCookies.js";

const env = { APPDATA: "C:\\Users\\Admin\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\Admin\\AppData\\Local" };

function fakeFs(files: string[], dirs: Record<string, string[]> = {}): BrowserFs {
  const set = new Set(files.map((f) => f.toLowerCase()));
  return {
    exists: (p) => set.has(p.toLowerCase()),
    listDirs: (p) => dirs[p] ?? [],
  };
}

const FF_ROOT = "C:\\Users\\Admin\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles";
const EDGE = "C:\\Users\\Admin\\AppData\\Local\\Microsoft\\Edge\\User Data\\Local State";
const CHROME = "C:\\Users\\Admin\\AppData\\Local\\Google\\Chrome\\User Data\\Local State";
const BRAVE = "C:\\Users\\Admin\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Local State";

describe("browser detection on Windows", () => {
  it("lists installed browsers in firefox, edge, chrome, brave order", () => {
    const fs = fakeFs([`${FF_ROOT}\\abc.default-release\\cookies.sqlite`, BRAVE, CHROME, EDGE], { [FF_ROOT]: ["abc.default-release"] });
    expect(detectBrowsers(env, fs, "win32")).toEqual(["firefox", "edge", "chrome", "brave"]);
  });

  it("finds Edge alone, which every Windows PC has but may never have used to sign in", () => {
    expect(detectBrowsers(env, fakeFs([EDGE]), "win32")).toEqual(["edge"]);
  });

  it("needs a Firefox profile that has a cookie database, not just the folder", () => {
    const empty = fakeFs([], { [FF_ROOT]: ["Crash Reports-ish"] });
    expect(detectBrowsers(env, empty, "win32")).toEqual([]);
  });

  it("finds the Microsoft Store build of Firefox", () => {
    const root = "C:\\Users\\Admin\\AppData\\Local\\Packages\\Mozilla.Firefox_n80bbvh6b1yt2\\LocalCache\\Roaming\\Mozilla\\Firefox\\Profiles";
    const fs = fakeFs([`${root}\\p1\\cookies.sqlite`], { [root]: ["p1"] });
    expect(detectBrowsers(env, fs, "win32")).toEqual(["firefox"]);
  });

  it("returns nothing when the profile folders are not there, when APPDATA is unset, or off Windows", () => {
    expect(detectBrowsers(env, fakeFs([]), "win32")).toEqual([]);
    expect(detectBrowsers({}, fakeFs([EDGE]), "win32")).toEqual([]);
    expect(detectBrowsers(env, fakeFs([EDGE]), "linux")).toEqual([]);
  });

  it("knows which browsers are Chromium based", () => {
    expect(isChromium("firefox")).toBe(false);
    expect(isChromium("edge")).toBe(true);
    expect(isChromium("brave")).toBe(true);
  });
});
