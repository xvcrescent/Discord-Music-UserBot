import { describe, expect, it } from "vitest";
import { detectSpotifyTarget } from "../src/decision/spotifyUrl.js";

describe("Spotify URL detection", () => {
  it("reads track, album, and playlist links and URIs", () => {
    expect(detectSpotifyTarget("https://open.spotify.com/track/11dFghVXANMlKmJXsNCbNl")).toEqual({
      kind: "track",
      id: "11dFghVXANMlKmJXsNCbNl",
    });
    expect(detectSpotifyTarget("https://open.spotify.com/track/11dFghVXANMlKmJXsNCbNl?si=abc")).toEqual({
      kind: "track",
      id: "11dFghVXANMlKmJXsNCbNl",
    });
    expect(detectSpotifyTarget("https://open.spotify.com/intl-pt-br/album/4LH4d3cOWNNsVw41Gqt2kv")).toEqual({
      kind: "album",
      id: "4LH4d3cOWNNsVw41Gqt2kv",
    });
    expect(detectSpotifyTarget("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")).toEqual({
      kind: "playlist",
      id: "37i9dQZF1DXcBWIGoYBM5M",
    });
  });

  it("extracts a link wrapped in extra text", () => {
    expect(
      detectSpotifyTarget("please <https://open.spotify.com/track/abcDEF123> thanks"),
    ).toEqual({ kind: "track", id: "abcDEF123" });
  });

  it("leaves plain text, YouTube links, and non-playable Spotify paths alone", () => {
    expect(detectSpotifyTarget("radiohead creep")).toBeNull();
    expect(detectSpotifyTarget("spotify playlist recommendations")).toBeNull();
    expect(detectSpotifyTarget("https://www.youtube.com/watch?v=XFkzRNyygfk")).toBeNull();
    expect(detectSpotifyTarget("https://open.spotify.com/artist/4Z8W4fKeB5YxbusRsdQVPb")).toBeNull();
    expect(detectSpotifyTarget("https://open.spotify.com/user/ethan")).toBeNull();
  });
});
