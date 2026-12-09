import { describe, expect, it } from "vitest";
import { parseDmCommand } from "../src/decision/commands.js";
import { OTHER_LINK } from "../src/decision/replies.js";
import { detectSpotifyTarget } from "../src/decision/spotifyUrl.js";
import { resolveRequest } from "../src/handleDm.js";
import type { AppConfig } from "../src/config.js";

describe("Spotify commands", () => {
  it.each([
    ["previous", "previous"],
    ["prev", "previous"],
    ["back", "previous"],
    ["now playing", "now"],
    ["np", "now"],
  ] as const)("reads %s as %s", (text, name) => {
    expect(parseDmCommand(text)).toEqual({ kind: "control", name });
  });

  it("reads shuffle and repeat with an optional argument", () => {
    expect(parseDmCommand("shuffle")).toMatchObject({ kind: "control", name: "shuffle" });
    expect(parseDmCommand("shuffle on")).toMatchObject({ kind: "control", name: "shuffle", argument: "on" });
    expect(parseDmCommand("repeat song")).toMatchObject({ kind: "control", name: "repeat", argument: "song" });
    expect(parseDmCommand("loop off")).toMatchObject({ kind: "control", name: "repeat", argument: "off" });
  });

  it("reads status", () => {
    expect(parseDmCommand("status")).toEqual({ kind: "status" });
  });

  it("still treats song names as requests", () => {
    expect(parseDmCommand("back in black")).toMatchObject({ kind: "request", query: "back in black" });
    expect(parseDmCommand("shuffle dance")).toMatchObject({ kind: "request" });
  });
});

const config = { spotifyClientId: "id", spotifyClientSecret: "secret", maxTracks: 3 } as AppConfig;
const noKeys = { spotifyClientId: "", spotifyClientSecret: "", maxTracks: 3 } as AppConfig;

function fakeSpotify() {
  return {
    resolve: async (target: { kind: string; id: string }) =>
      target.kind === "track"
        ? { tracks: [{ title: "Song", artist: "Artist", uri: `spotify:track:${target.id}` }], truncated: false }
        : { tracks: [{ title: "A", artist: "X", uri: "spotify:track:a" }, { title: "B", artist: "X", uri: "spotify:track:b" }], truncated: true },
    searchTrack: async (query: string) => (query === "nothing" ? null : { title: "Found", artist: "Band", uri: "spotify:track:found" }),
  } as never;
}

describe("resolveRequest", () => {
  it("turns a track link into its URI with a label", async () => {
    const link = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
    const request = await resolveRequest({ spotify: fakeSpotify(), config }, link, detectSpotifyTarget(link));
    expect(request).toEqual({
      label: "Artist — Song",
      startUri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
      followUris: [],
      queueUris: ["spotify:track:4uLU6hMCjMI75M1A2tKUQC"],
    });
  });

  it("plays a track link even without Web API keys", async () => {
    const link = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
    const request = await resolveRequest({ spotify: null, config: noKeys }, link, detectSpotifyTarget(link));
    expect(request).toMatchObject({ label: "that song", startUri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC" });
  });

  it("plays a playlist as a context and lists its tracks for queueing", async () => {
    const link = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
    const request = await resolveRequest({ spotify: fakeSpotify(), config }, link, detectSpotifyTarget(link));
    expect(request).toMatchObject({
      label: "that playlist",
      startUri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
      queueUris: ["spotify:track:a", "spotify:track:b"],
    });
    expect((request as { note?: string }).note).toMatch(/first 2 songs/);
  });

  it("refuses other links", async () => {
    const link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    expect(await resolveRequest({ spotify: fakeSpotify(), config }, link, detectSpotifyTarget(link))).toBe(OTHER_LINK);
  });

  it("searches by name with Web API keys and explains when it can't", async () => {
    expect(await resolveRequest({ spotify: fakeSpotify(), config }, "some song", null)).toMatchObject({ startUri: "spotify:track:found", label: "Band — Found" });
    expect(await resolveRequest({ spotify: fakeSpotify(), config }, "nothing", null)).toBe('I couldn\'t find "nothing" on Spotify.');
    expect(await resolveRequest({ spotify: null, config: noKeys }, "some song", null)).toMatch(/SPOTIFY_CLIENT_ID/);
  });

  it("asks for the Spotify login before Liked Songs", async () => {
    const reply = await resolveRequest({ spotify: null, spotifyUser: { hasRefreshToken: () => false } as never, config }, "liked songs", null);
    expect(reply).toMatch(/npm run spotify:login/);
  });

  it("plays Liked Songs as the first song plus the rest", async () => {
    const spotifyUser = {
      hasRefreshToken: () => true,
      savedTracks: async () => ({
        tracks: [
          { title: "1", artist: "A", uri: "spotify:track:1" },
          { title: "2", artist: "A", uri: "spotify:track:2" },
        ],
        truncated: true,
        total: 10,
      }),
    } as never;
    const request = await resolveRequest({ spotify: null, spotifyUser, config }, "liked songs", null);
    expect(request).toEqual({
      label: "your Liked Songs",
      startUri: "spotify:track:1",
      followUris: ["spotify:track:2"],
      queueUris: ["spotify:track:1", "spotify:track:2"],
      note: "Liked Songs has 10 songs; I took the first 2.",
    });
  });
});
