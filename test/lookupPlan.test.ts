import { describe, expect, it } from "vitest";
import { needsLiveVoiceLookup, requesterInBotChannel } from "../src/decision/lookupPlan.js";
import type { VoicePresence } from "../src/types.js";

const here: VoicePresence = { guildId: "g1", guildName: "One", channelId: "c1", channelName: "General" };
const elsewhere: VoicePresence = { guildId: "g2", guildName: "Two", channelId: "c2", channelName: "Music" };

describe("live voice lookup plan", () => {
  it("detects a requester who is in the channel the bot is in", () => {
    expect(requesterInBotChannel(["c1"], [here])).toBe(true);
    expect(requesterInBotChannel(["c1"], [elsewhere])).toBe(false);
    expect(requesterInBotChannel([], [here])).toBe(false);
  });

  it("never looks anything up for someone already in the bot's channel", () => {
    expect(needsLiveVoiceLookup({ kind: "join", inBotChannel: true, cachedPresenceCount: 1 })).toBe(false);
    expect(needsLiveVoiceLookup({ kind: "request", inBotChannel: true, cachedPresenceCount: 0 })).toBe(false);
  });

  it("looks up for a join from someone outside the bot's channel", () => {
    expect(needsLiveVoiceLookup({ kind: "join", inBotChannel: false, cachedPresenceCount: 1 })).toBe(true);
  });

  it("looks up a song request only when the cache has no voice channel for the requester", () => {
    expect(needsLiveVoiceLookup({ kind: "request", inBotChannel: false, cachedPresenceCount: 0 })).toBe(true);
    expect(needsLiveVoiceLookup({ kind: "request", inBotChannel: false, cachedPresenceCount: 1 })).toBe(false);
  });

  it("does not look up for other commands", () => {
    expect(needsLiveVoiceLookup({ kind: "other", inBotChannel: false, cachedPresenceCount: 0 })).toBe(false);
  });
});
