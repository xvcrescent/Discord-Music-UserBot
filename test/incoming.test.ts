import { describe, expect, it } from "vitest";
import { decideIncoming } from "../src/decision/incoming.js";
import type { PendingChoice, VoicePresence } from "../src/types.js";

const owner = "111";
const friend = "222";
const studio: VoicePresence = {
  guildId: "g1",
  guildName: "Studio",
  channelId: "c1",
  channelName: "General",
};
const friends: VoicePresence = {
  guildId: "g2",
  guildName: "Friends",
  channelId: "c2",
  channelName: "Music",
};

function decide(overrides: Partial<Parameters<typeof decideIncoming>[0]>) {
  return decideIncoming({
    authorId: owner,
    ownerId: owner,
    allowedUserIds: [],
    unauthorized: "ignore",
    text: "creep",
    presences: [studio],
    sessions: [],
    pending: null,
    now: 1_000,
    pendingTtlMs: 60_000,
    ...overrides,
  });
}

describe("incoming DM decisions", () => {
  it("ignores strangers by default and can reply instead", () => {
    expect(decide({ authorId: friend, text: "skip" }).type).toBe("ignore");
    const replied = decide({ authorId: friend, unauthorized: "reply", text: "skip" });
    expect(replied.type).toBe("reply");
    if (replied.type === "reply") expect(replied.text).toMatch(/can't use/i);
  });

  it("lets an allowlisted friend request a song in the one shared voice channel", () => {
    const decision = decide({ authorId: friend, allowedUserIds: [friend], text: "creep" });
    expect(decision).toMatchObject({
      type: "enqueue",
      channelKey: "g1:c1",
      query: "creep",
      spotify: null,
    });
  });

  it("tells the owner when they are not in a mutual voice channel", () => {
    const decision = decide({ presences: [], text: "creep" });
    expect(decision.type).toBe("reply");
    if (decision.type === "reply") expect(decision.text).toMatch(/couldn't find you in a voice channel/i);
  });

  it("asks which server when voice is ambiguous, then accepts the numbered follow-up", () => {
    const asked = decide({ presences: [studio, friends], text: "creep" });
    expect(asked.type).toBe("ask");
    if (asked.type !== "ask") return;
    expect(asked.text).toMatch(/1\. Studio/);
    expect(asked.text).toMatch(/2\. Friends/);
    const chosen = decide({
      presences: [studio, friends],
      text: "2",
      pending: asked.nextPending,
    });
    expect(chosen).toMatchObject({
      type: "enqueue",
      channelKey: "g2:c2",
      query: "creep",
    });
  });

  it("keeps a song request distinct from skip, stop, leave, and queue", () => {
    expect(decide({ text: "skip" }).type).toBe("control");
    expect(decide({ text: "stop", sessions: [studio], presences: [] })).toMatchObject({
      type: "control",
      name: "stop",
      channelKey: "g1:c1",
    });
    expect(decide({ text: "leave", presences: [], sessions: [] }).type).toBe("reply");
    expect(decide({ text: "queue", sessions: [studio], presences: [] })).toMatchObject({
      type: "control",
      name: "queue",
    });
    expect(decide({ text: "https://open.spotify.com/track/abc123" })).toMatchObject({
      type: "enqueue",
      spotify: { kind: "track", id: "abc123" },
    });
  });

  it("treats join and rejoin as a join command, not a song, while play join still searches", () => {
    expect(decide({ text: "join" })).toMatchObject({ type: "join", presence: studio });
    expect(decide({ text: "rejoin" })).toMatchObject({ type: "join", presence: studio });
    expect(decide({ text: "play join" })).toMatchObject({ type: "enqueue", query: "join", channelKey: "g1:c1" });
  });

  it("rejoins the bot's current channel if the user is still there, even when also in another server", () => {
    const decision = decide({
      text: "join",
      presences: [friends, studio],
      sessions: [studio],
      activeChannelKey: "g1:c1",
    });
    expect(decision).toMatchObject({ type: "join", presence: studio });
  });

  it("asks which server when join is ambiguous and the user is not in the bot's channel", () => {
    const asked = decide({ text: "join", presences: [studio, friends], sessions: [] });
    expect(asked.type).toBe("ask");
    if (asked.type !== "ask") return;
    expect(asked.text).toMatch(/join you there/i);
    const chosen = decide({
      presences: [studio, friends],
      text: "2",
      pending: asked.nextPending,
    });
    expect(chosen).toMatchObject({ type: "join", presence: friends });
  });

  it("returns a join with no presence when the user is not in a voice channel", () => {
    expect(decide({ text: "join", presences: [] })).toMatchObject({ type: "join", presence: null });
  });

  it("drops an expired server question and treats the next text as a new request", () => {
    const pending: PendingChoice = {
      kind: "request",
      query: "old song",
      presences: [studio, friends],
      createdAt: 0,
    };
    const decision = decide({
      text: "2",
      pending,
      now: 120_000,
      pendingTtlMs: 1_000,
      presences: [studio],
    });
    expect(decision).toMatchObject({ type: "enqueue", query: "2", channelKey: "g1:c1" });
  });
});
