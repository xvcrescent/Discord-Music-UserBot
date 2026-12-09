import { describe, expect, it } from "vitest";
import {
  describeVoiceEndpoint,
  isStaleVoiceSessionError,
  judgeGateway,
  voiceBackoffMs,
} from "../src/discord/voiceRecovery.js";

describe("voiceBackoffMs", () => {
  it("doubles and caps", () => {
    expect(voiceBackoffMs(0)).toBe(2000);
    expect(voiceBackoffMs(1)).toBe(4000);
    expect(voiceBackoffMs(2)).toBe(8000);
    expect(voiceBackoffMs(10)).toBe(30000);
    expect(voiceBackoffMs(50, 1000, 5000)).toBe(5000);
  });
});

describe("isStaleVoiceSessionError", () => {
  it("flags dead voice sessions and network drops", () => {
    expect(isStaleVoiceSessionError("Voice websocket closed with 4006: Session is no longer valid.")).toBe(true);
    expect(isStaleVoiceSessionError("Client network socket disconnected before secure TLS connection was established")).toBe(true);
    expect(isStaleVoiceSessionError("VOICE_CONNECTION_ATTEMPTS_EXCEEDED after 5 attempts")).toBe(true);
    expect(isStaleVoiceSessionError("VOICE_CONNECTION_TIMEOUT")).toBe(true);
  });
  it("ignores unrelated errors", () => {
    expect(isStaleVoiceSessionError("Missing Permissions")).toBe(false);
    expect(isStaleVoiceSessionError("Voice channel General is not available.")).toBe(false);
  });
});

describe("describeVoiceEndpoint", () => {
  it("keeps host and port", () => {
    expect(describeVoiceEndpoint("c-ord16-14579de7.discord.media:2087")).toBe("c-ord16-14579de7.discord.media:2087");
    expect(describeVoiceEndpoint("wss://x.discord.media:443/?v=8")).toBe("x.discord.media:443");
    expect(describeVoiceEndpoint(undefined)).toBe("none");
  });
});

describe("judgeGateway", () => {
  const base = { now: 1_000_000, processStartedAt: 0, lastAliveAt: 999_000, shardStatus: 0, notReadySince: null };
  it("is ok when alive and ready", () => {
    expect(judgeGateway(base)).toBe("ok");
  });
  it("gives startup a grace period", () => {
    expect(judgeGateway({ ...base, now: 60_000, lastAliveAt: 0 })).toBe("starting");
  });
  it("flags a silent ready shard as a zombie", () => {
    expect(judgeGateway({ ...base, lastAliveAt: 1_000_000 - 121_000 })).toBe("zombie");
  });
  it("flags a shard stuck not-ready", () => {
    expect(judgeGateway({ ...base, shardStatus: 1, notReadySince: 1_000_000 - 91_000 })).toBe("not-ready");
    expect(judgeGateway({ ...base, shardStatus: 1, notReadySince: 1_000_000 - 10_000 })).toBe("ok");
  });
  it("flags a disconnected shard immediately", () => {
    expect(judgeGateway({ ...base, now: 10, shardStatus: 5 })).toBe("disconnected");
  });
});
