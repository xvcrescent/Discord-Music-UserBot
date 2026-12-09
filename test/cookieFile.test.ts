import { describe, expect, it } from "vitest";
import { createCookieFileWatcher, inspectCookieText, parseNetscapeCookies } from "../src/youtube/cookieFile.js";
import { ytdlpExtrasFor } from "../src/youtube/ytdlp.js";

const NOW = Date.UTC(2026, 11, 9) ;
const sec = (ms: number) => Math.floor(ms / 1000);
const line = (domain: string, name: string, expires: number) => [domain, "TRUE", "/", "TRUE", String(expires), name, "value"].join("\t");
const file = (...lines: string[]) => ["# Netscape HTTP Cookie File", "", ...lines].join("\n");
const FUTURE = sec(NOW) + 90 * 86400;
const PAST = sec(NOW) - 5 * 86400;

describe("cookies file check", () => {
  it("accepts a signed-in Netscape export and says when sign-in lasts", () => {
    const report = inspectCookieText(file(line(".youtube.com", "LOGIN_INFO", FUTURE), line(".youtube.com", "VISITOR_INFO1_LIVE", 0)), NOW);
    expect(report.status).toBe("ok");
    expect(report.usable).toBe(true);
    expect(report.message).toContain("using data\\youtube-cookies.txt");
    expect(report.message).toContain("2027-03-09");
  });

  it("accepts #HttpOnly_ lines and a BOM, as yt-dlp does", () => {
    const text = "\uFEFF" + file("#HttpOnly_" + line(".youtube.com", "__Secure-3PSID", FUTURE));
    expect(parseNetscapeCookies(text).cookies).toHaveLength(1);
    expect(inspectCookieText(text, NOW).usable).toBe(true);
  });

  it("rejects JSON or other non-Netscape files", () => {
    const report = inspectCookieText('[{"name":"SID","domain":".youtube.com"}]', NOW);
    expect(report.status).toBe("invalid");
    expect(report.usable).toBe(false);
    expect(report.message).toContain("Netscape");
  });

  it("rejects an empty file and one without youtube.com cookies", () => {
    expect(inspectCookieText("# Netscape HTTP Cookie File\n", NOW).status).toBe("invalid");
    const other = inspectCookieText(file(line(".example.com", "SID", FUTURE)), NOW);
    expect(other.status).toBe("invalid");
    expect(other.message).toContain("youtube.com");
  });

  it("rejects a file whose sign-in cookies have expired, and names the date", () => {
    const report = inspectCookieText(file(line(".youtube.com", "SID", PAST), line(".youtube.com", "LOGIN_INFO", PAST)), NOW);
    expect(report.status).toBe("expired");
    expect(report.usable).toBe(false);
    expect(report.message).toContain("2026-12-04");
  });

  it("warns, but still uses, a signed-out export", () => {
    const report = inspectCookieText(file(line(".youtube.com", "VISITOR_INFO1_LIVE", FUTURE)), NOW);
    expect(report.usable).toBe(true);
    expect(report.message).toContain("signed out");
  });

  it("logs once per change and only re-reads when the file changes", () => {
    const logs: string[] = [];
    let current: { text: string; mtimeMs: number; size: number } | null = null;
    let reads = 0;
    const watcher = createCookieFileWatcher("/d/youtube-cookies.txt", {
      read: () => {
        reads += 1;
        return current;
      },
      now: () => NOW,
      log: (l) => logs.push(l),
    });
    expect(watcher.check().status).toBe("missing");
    expect(logs).toEqual([]);
    current = { text: "garbage", mtimeMs: 1, size: 7 };
    expect(watcher.check().status).toBe("invalid");
    watcher.check();
    watcher.check();
    expect(logs).toHaveLength(1);
    const text = file(line(".youtube.com", "SID", FUTURE));
    current = { text, mtimeMs: 2, size: text.length };
    expect(watcher.check().usable).toBe(true);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("using data\\youtube-cookies.txt");
    expect(reads).toBe(5);
  });

  it("reports an unreadable file instead of throwing", () => {
    const logs: string[] = [];
    const watcher = createCookieFileWatcher("/d/c.txt", {
      read: () => {
        throw Object.assign(new Error("x"), { code: "EBUSY" });
      },
      log: (l) => logs.push(l),
    });
    expect(watcher.check().status).toBe("unreadable");
    expect(logs[0]).toContain("EBUSY");
  });
});

describe("extras with the cookies file check", () => {
  it("ignores a bad file, uses a good one, and tells the session when the source changes", () => {
    let report = { status: "invalid", usable: false, message: "", signature: "a" } as const;
    let current: { status: string; usable: boolean; message: string; signature: string } = report;
    let changes = 0;
    const extras = ytdlpExtrasFor(
      { ytDlpCookiesFile: "/d/c.txt", ytDlpCookiesFromBrowser: "", ytDlpJsRuntime: false },
      { cookieFile: { check: () => current as never }, onCookieSourceChange: () => (changes += 1) },
    );
    expect(extras().cookies).toEqual([]);
    current = { status: "ok", usable: true, message: "", signature: "b" };
    expect(extras().cookies).toEqual(["--cookies", "/d/c.txt"]);
    expect(changes).toBe(1);
    extras();
    expect(changes).toBe(1);
    void report;
  });
});
