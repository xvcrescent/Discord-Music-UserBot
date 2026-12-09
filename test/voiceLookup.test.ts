import { describe, expect, it } from "vitest";
import {
  classifyVoice,
  findMutualVoice,
  matchServerChoice,
  resolveControlTarget,
  type GuildVoiceSnapshot,
} from "../src/decision/voiceLookup.js";
import { presencesForUser } from "../src/discord/voiceSnapshot.js";

const studio: GuildVoiceSnapshot = {
  guildId: "g-studio",
  guildName: "Studio",
  mutual: true,
  voice: [{ userId: "ethan", channelId: "c-general", channelName: "General" }],
};

const friends: GuildVoiceSnapshot = {
  guildId: "g-friends",
  guildName: "Friends",
  mutual: true,
  voice: [{ userId: "ethan", channelId: "c-music", channelName: "Music" }],
};

const strangers: GuildVoiceSnapshot = {
  guildId: "g-other",
  guildName: "Not Mutual",
  mutual: false,
  voice: [{ userId: "ethan", channelId: "c-secret", channelName: "Secret" }],
};

describe("mutual voice lookup", () => {
  it("returns the one shared voice channel", () => {
    const hits = findMutualVoice([studio, { ...friends, voice: [] }], "ethan");
    expect(classifyVoice(hits)).toEqual({
      status: "one",
      presence: {
        guildId: "g-studio",
        guildName: "Studio",
        channelId: "c-general",
        channelName: "General",
      },
    });
  });

  it("ignores servers that are not mutual and people who are not the requester", () => {
    const hits = findMutualVoice(
      [
        strangers,
        {
          ...studio,
          voice: [{ userId: "someone-else", channelId: "c-general", channelName: "General" }],
        },
      ],
      "ethan",
    );
    expect(hits).toEqual([]);
    expect(classifyVoice(hits)).toEqual({ status: "none" });
  });

  it("does not guess when the requester is in voice in more than one mutual server", () => {
    const hits = findMutualVoice([studio, friends, strangers], "ethan");
    expect(classifyVoice(hits)).toEqual({
      status: "ambiguous",
      presences: [
        {
          guildId: "g-studio",
          guildName: "Studio",
          channelId: "c-general",
          channelName: "General",
        },
        {
          guildId: "g-friends",
          guildName: "Friends",
          channelId: "c-music",
          channelName: "Music",
        },
      ],
    });
  });

  it("accepts a follow-up number, server name, or id, and refuses a tie", () => {
    const hits = findMutualVoice([studio, friends], "ethan");
    expect(matchServerChoice("2", hits)).toEqual({ status: "chosen", presence: hits[1] });
    expect(matchServerChoice("friends", hits)).toEqual({ status: "chosen", presence: hits[1] });
    expect(matchServerChoice("g-studio", hits)).toEqual({ status: "chosen", presence: hits[0] });
    expect(matchServerChoice("Studio / General", hits)).toEqual({ status: "chosen", presence: hits[0] });
    expect(matchServerChoice("nope", hits)).toEqual({ status: "none" });
    expect(matchServerChoice("general", [hits[0]!, { ...hits[1]!, channelName: "General" }])).toEqual({
      status: "ambiguous",
    });
  });

  it("reads voice states out of a discord.js-shaped guild cache", () => {
    const guilds = [
      {
        id: "g-studio",
        name: "Studio",
        voiceStates: {
          cache: new Map([
            [
              "ethan",
              {
                id: "ethan",
                channelId: "c-general",
                channel: { id: "c-general", name: "General", type: 2 },
              },
            ],
            ["other", { id: "other", channelId: null, channel: null }],
          ]),
        },
      },
      {
        id: "g-text",
        name: "No Voice",
        voiceStates: { cache: new Map() },
      },
    ];
    expect(presencesForUser(guilds, "ethan")).toEqual([
      {
        guildId: "g-studio",
        guildName: "Studio",
        channelId: "c-general",
        channelName: "General",
      },
    ]);
  });
});

describe("control target", () => {
  it("uses the only live voice channel and does not guess among several", () => {
    const hits = findMutualVoice([studio, friends], "ethan");
    expect(resolveControlTarget({ presences: [hits[0]!], sessions: [] })).toEqual({
      status: "one",
      channelKey: "g-studio:c-general",
    });
    expect(resolveControlTarget({ presences: hits, sessions: [] }).status).toBe("ambiguous");
  });

  it("falls back to the only existing session when the sender has left voice", () => {
    const hits = findMutualVoice([studio], "ethan");
    expect(resolveControlTarget({ presences: [], sessions: hits })).toEqual({
      status: "one",
      channelKey: "g-studio:c-general",
    });
    expect(resolveControlTarget({ presences: [], sessions: [] })).toEqual({ status: "none" });
  });
});
