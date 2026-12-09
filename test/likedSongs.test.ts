import { describe, expect, it } from "vitest";
import { isLikedSongsQuery } from "../src/decision/likedSongs.js";

describe("liked songs phrases", () => {
  it.each([
    "liked songs",
    "likes songs",
    "play likes songs",
    "play liked songs",
    "my liked songs",
    "https://open.spotify.com/collection/tracks",
    "spotify:collection:tracks",
  ])("treats %s as Liked Songs", (text) => {
    expect(isLikedSongsQuery(text)).toBe(true);
  });

  it("does not treat a normal song as Liked Songs", () => {
    expect(isLikedSongsQuery("she likes girls")).toBe(false);
    expect(isLikedSongsQuery("liked")).toBe(false);
  });
});
