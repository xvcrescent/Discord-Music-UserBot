import { describe, expect, it } from "vitest";
import { decideIncoming } from "../src/decision/incoming.js";
import { isSideChatCommand, isVoiceChatChannelType, sideChatPresence } from "../src/decision/sideChat.js";
import { channelKey, type VoicePresence } from "../src/types.js";

describe("side chat classification", () => {
  it.each([
    "skip", "next", "!skip", ".stop", "leave", "dc", "disconnect", "join", "rejoin", "!join", ".rejoin", "queue", "q", "pause", "resume", "unpause",
    "remove 2", "rm 1,3", "delete 4", "eq", "equalizer", "bass +2", "treble down", "volume 50", "vol", "help", "commands",
    "play creep radiohead", "!play Doov Might Just",
    "https://open.spotify.com/track/abc123", "spotify:track:abc123", "status", "spotify", "np", "now playing",
    "previous", "back", "shuffle", "shuffle off", "repeat song", "loop",
  ])("acts on %s", (text) => {
    expect(isSideChatCommand(text)).toBe(true);
  });

  it.each([
    "", "creep radiohead", "lol that was funny", "skip the current song please", "play", "bass is too loud",
    "check this out https://youtu.be/dQw4w9WgXcQ", "https://example.com/song.mp3", "delete this message", "remove the thing",
    "https://open.spotify.com/artist/abc",
    // The Spotify version never plays YouTube, so YouTube links in side chat are just chat.
    "https://youtu.be/dQw4w9WgXcQ", "https://www.youtube.com/watch?v=abc", "!https://music.youtube.com/watch?v=x",
  ])("ignores %s", (text) => {
    expect(isSideChatCommand(text)).toBe(false);
  });

  it("only voice and stage channels are side chats", () => {
    expect(isVoiceChatChannelType(2)).toBe(true);
    expect(isVoiceChatChannelType(13)).toBe(true);
    expect(isVoiceChatChannelType(0)).toBe(false);
    expect(isVoiceChatChannelType(5)).toBe(false);
    expect(isVoiceChatChannelType(undefined)).toBe(false);
  });
});

describe("side chat target", () => {
  const chat = sideChatPresence({ guildId: "g1", guildName: "WARDOGS", channelId: "v7", channelName: "Voice 7" });
  const elsewhere: VoicePresence = { guildId: "g2", guildName: "Other", channelId: "x9", channelName: "Lounge" };
  const base = {
    authorId: "111", ownerId: "111", allowedUserIds: [], allowAnyone: true, unauthorized: "ignore" as const,
    sessions: [], pending: null, now: 1, pendingTtlMs: 60_000,
  };

  it("uses the chat's channel even when the sender is not found in voice", () => {
    const d = decideIncoming({ ...base, text: "play creep", presences: [], forcedPresence: chat });
    expect(d).toMatchObject({ type: "enqueue", channelKey: channelKey(chat), query: "creep" });
  });

  it("ignores the sender's own voice presence and any pending choice", () => {
    const d = decideIncoming({ ...base, text: "play creep", presences: [elsewhere], forcedPresence: chat });
    expect(d).toMatchObject({ type: "enqueue", channelKey: channelKey(chat) });
  });

  it("applies controls to the chat's channel, never asking which server", () => {
    const d = decideIncoming({
      ...base, text: "skip", presences: [elsewhere, chat], sessions: [elsewhere, chat], forcedPresence: chat,
    });
    expect(d).toMatchObject({ type: "control", name: "skip", channelKey: channelKey(chat) });
    const r = decideIncoming({ ...base, text: "rm 2", presences: [], forcedPresence: chat });
    expect(r).toMatchObject({ type: "control", name: "remove", positions: [2], channelKey: channelKey(chat) });
  });

  it("DMs without a forced presence still need voice", () => {
    expect(decideIncoming({ ...base, text: "creep", presences: [] }).type).toBe("reply");
  });

  it("join in side chat looks up the sender instead of using the chat's channel", () => {
    const d = decideIncoming({ ...base, text: "join", presences: [elsewhere], forcedPresence: chat });
    expect(d).toMatchObject({ type: "join", presence: elsewhere });
  });
});
