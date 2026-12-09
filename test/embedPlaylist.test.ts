import { describe, expect, it, vi } from "vitest";
import { readEmbeddedPlaylist } from "../src/spotify/embedPlaylist.js";
import { SpotifyMetadata } from "../src/spotify/client.js";

function embedHtml(tracks: Array<{ title: string; subtitle: string }>): string {
  const payload = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              type: "playlist",
              trackList: tracks.map((track) => ({ ...track, entityType: "track" })),
            },
          },
        },
      },
    },
  };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script></html>`;
}

describe("Spotify playlist embed fallback", () => {
  it("reads titles and artists from the public embed page", async () => {
    const fetchImpl = vi.fn(async () => new Response(embedHtml([
      { title: "Babydoll", subtitle: "Jamie Miller" },
      { title: "BbY WOW", subtitle: "KAROL G,\u00a0Judeline" },
    ])));
    const result = await readEmbeddedPlaylist("pl1", 50, fetchImpl as typeof fetch);
    expect(result?.tracks).toEqual([
      { title: "Babydoll", artist: "Jamie Miller", searchQuery: "Jamie Miller - Babydoll" },
      { title: "BbY WOW", artist: "KAROL G, Judeline", searchQuery: "KAROL G, Judeline - BbY WOW" },
    ]);
  });

  it("falls back to the embed when the playlist API is forbidden", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.startsWith("https://accounts.spotify.com/api/token")) {
        return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), { status: 200 });
      }
      if (href.includes("/v1/playlists/")) {
        return new Response(JSON.stringify({ error: { status: 403, message: "Forbidden" } }), { status: 403 });
      }
      if (href.startsWith("https://open.spotify.com/embed/playlist/")) {
        return new Response(embedHtml([{ title: "Song", subtitle: "Artist" }]), { status: 200 });
      }
      throw new Error(href);
    });
    const api = new SpotifyMetadata({
      clientId: "id",
      clientSecret: "secret",
      fetchImpl: fetchImpl as typeof fetch,
    });
    const result = await api.resolve({ kind: "playlist", id: "pl123" });
    expect(result.tracks).toEqual([
      { title: "Song", artist: "Artist", searchQuery: "Artist - Song" },
    ]);
  });
});
