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
    expect(config.soloistDeviceName).toBe("Discord Music Bot");
    expect(config.soloistInitialVolume).toBe(100);
    expect(config.soloistApiKey).toBe("");
    expect(config.soloistAudioDevice).toBe("");
    expect(config.audioWatchdog).toBe(false);
    expect(config.voiceChatPoll).toBe("active");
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

  it("reads the Spotify Soloist settings", () => {
    const config = readConfig({
      SPOTIFY_SOLOIST_API_KEY: " spak_test_value_123 ",
      SOLOIST_DEVICE_NAME: "Crescent Bot",
      SOLOIST_INITIAL_VOLUME: "250",
      SOLOIST_AUDIO_DEVICE: "{0.0.0.00000000}.{abc}",
      ALLOWED_USER_IDS: "111,222",
    });
    expect(config.soloistApiKey).toBe("spak_test_value_123");
    expect(config.soloistDeviceName).toBe("Crescent Bot");
    expect(config.soloistInitialVolume).toBe(100);
    expect(config.soloistAudioDevice).toBe("{0.0.0.00000000}.{abc}");
    expect(config.followUserId).toBe("111");
    expect(readConfig({ FOLLOW_USER_ID: "333", ALLOWED_USER_IDS: "111" }).followUserId).toBe("333");
    expect(readConfig({ SOLOIST_INITIAL_VOLUME: "35" }).soloistInitialVolume).toBe(35);
  });

  it("hides Spotify Soloist keys in errors even when they are not configured", () => {
    const text = publicError(new Error("bad key spak_AbCdEfGhIjKlMnOp123"), []);
    expect(text).toBe("bad key [redacted]");
  });

  it("strips secrets out of errors that might be sent back in a DM", () => {
    const text = publicError(new Error("login failed for super-secret-token"), ["super-secret-token"]);
    expect(text).toBe("login failed for [redacted]");
    expect(text).not.toContain("super-secret-token");
  });
});
