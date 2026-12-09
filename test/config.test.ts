import { describe, expect, it } from "vitest";
import { parseIdList, readConfig } from "../src/config.js";
import { publicError } from "../src/redact.js";

describe("config", () => {
  it("defaults to a silent refusal and a three minute idle timeout", () => {
    const config = readConfig({ DISCORD_TOKEN: "user-token" });
    expect(config.unauthorized).toBe("ignore");
    expect(config.idleTimeoutMs).toBe(180_000);
    expect(config.pendingTtlMs).toBe(120_000);
    expect(config.maxTracks).toBe(50);
    expect(config.allowedUserIds).toEqual([]);
    expect(config.selfDeaf).toBe(false);
    expect(config.ytDlpPath).toBe("yt-dlp");
    expect(config.audioWatchdog).toBe(false);
    expect(config.voiceChatPoll).toBe("active");
  });

  it("reads the yt-dlp cookie and JavaScript runtime settings", () => {
    const defaults = readConfig({});
    expect(defaults.ytDlpCookiesFromBrowser).toBe("");
    expect(defaults.ytDlpJsRuntime).toBe(true);
    expect(defaults.ytDlpCookiesFile.replace(/\\/g, "/")).toMatch(/\/data\/youtube-cookies\.txt$/);
    expect(readConfig({ YTDLP_COOKIES_FROM_BROWSER: " firefox " }).ytDlpCookiesFromBrowser).toBe("firefox");
    expect(readConfig({ YTDLP_JS_RUNTIME: "off" }).ytDlpJsRuntime).toBe(false);
    expect(readConfig({ YTDLP_JS_RUNTIME: "0" }).ytDlpJsRuntime).toBe(false);
  });

  it("turns automatic browser cookies off only when asked", () => {
    expect(readConfig({}).ytDlpAutoBrowserCookies).toBe(true);
    expect(readConfig({ YTDLP_AUTO_BROWSER_COOKIES: "on" }).ytDlpAutoBrowserCookies).toBe(true);
    expect(readConfig({ YTDLP_AUTO_BROWSER_COOKIES: "off" }).ytDlpAutoBrowserCookies).toBe(false);
    expect(readConfig({ YTDLP_AUTO_BROWSER_COOKIES: " 0 " }).ytDlpAutoBrowserCookies).toBe(false);
  });

  it("turns the audio watchdog on only when asked", () => {
    expect(readConfig({ AUDIO_WATCHDOG: "1" }).audioWatchdog).toBe(true);
    expect(readConfig({ AUDIO_WATCHDOG: "true" }).audioWatchdog).toBe(true);
    expect(readConfig({ AUDIO_WATCHDOG: "0" }).audioWatchdog).toBe(false);
    expect(readConfig({ AUDIO_WATCHDOG: "" }).audioWatchdog).toBe(false);
  });

  it("reads the voice chat poll mode", () => {
    expect(readConfig({ VOICE_CHAT_POLL: "off" }).voiceChatPoll).toBe("off");
    expect(readConfig({ VOICE_CHAT_POLL: "all" }).voiceChatPoll).toBe("all");
    expect(readConfig({ VOICE_CHAT_POLL: "whatever" }).voiceChatPoll).toBe("active");
  });

  it("parses allowlist ids and the reply mode", () => {
    expect(parseIdList(" 111, 222\n333 ")).toEqual(["111", "222", "333"]);
    const config = readConfig({
      ALLOWED_USER_IDS: "111,222",
      UNAUTHORIZED_BEHAVIOR: "reply",
      IDLE_TIMEOUT_SECONDS: "15",
      SELF_DEAF: "false",
    });
    expect(config.allowedUserIds).toEqual(["111", "222"]);
    expect(config.unauthorized).toBe("reply");
    expect(config.idleTimeoutMs).toBe(15_000);
    expect(config.selfDeaf).toBe(false);
  });

  it("strips secrets out of errors that might be sent back in a DM", () => {
    const text = publicError(new Error("login failed for super-secret-token"), ["super-secret-token"]);
    expect(text).toBe("login failed for [redacted]");
    expect(text).not.toContain("super-secret-token");
  });
});
