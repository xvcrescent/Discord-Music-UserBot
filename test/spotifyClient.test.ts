import { describe, expect, it, vi } from "vitest";
import { SpotifyMetadata } from "../src/spotify/client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function client(fetchImpl: typeof fetch) {
  return new SpotifyMetadata({
    clientId: "client-id",
    clientSecret: "client-secret",
    market: "US",
    maxTracks: 2,
    fetchImpl,
    now: () => 0,
  });
}

describe("Spotify metadata client", () => {
  it("searches a plain-text request into a track URI and does not ask for audio", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.startsWith("https://accounts.spotify.com/api/token")) {
        return jsonResponse({ access_token: "token-1", expires_in: 3600 });
      }
      if (href.startsWith("https://api.spotify.com/v1/search")) {
        return jsonResponse({
          tracks: { items: [{ id: "creep1", name: "Creep", type: "track", artists: [{ name: "Radiohead" }] }] },
        });
      }
      throw new Error(`unexpected ${href}`);
    });

    const track = await client(fetchImpl as typeof fetch).searchTrack("creep");
    expect(track).toEqual({
      title: "Creep",
      artist: "Radiohead",
      uri: "spotify:track:creep1",
    });
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls.every((url) => url.startsWith("https://accounts.spotify.com/") || url.startsWith("https://api.spotify.com/v1/"))).toBe(true);
    expect(urls.some((url) => url.includes("/audio") || url.includes("stream"))).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reuses the client-credentials token and resolves a playlist, skipping empty items", async () => {
    let tokens = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.startsWith("https://accounts.spotify.com/api/token")) {
        tokens += 1;
        return jsonResponse({ access_token: "token-1", expires_in: 3600 });
      }
      if (href.includes("/v1/playlists/pl123/tracks")) {
        return jsonResponse({
          items: [
            { track: null },
            { track: { name: "Idioteque", type: "track", artists: [{ name: "Radiohead" }] } },
            { track: { name: "Local File", type: "track", artists: [{ name: "Ethan" }] } },
            { track: { name: "Should Not Queue", type: "track", artists: [{ name: "Nope" }] } },
          ],
          next: null,
        });
      }
      throw new Error(`unexpected ${href}`);
    });
    const api = client(fetchImpl as typeof fetch);
    const first = await api.resolve({ kind: "playlist", id: "pl123" });
    const second = await api.resolve({ kind: "playlist", id: "pl123" });
    expect(first.tracks.map((track) => track.title)).toEqual(["Idioteque", "Local File"]);
    expect(first.truncated).toBe(true);
    expect(second.tracks).toHaveLength(2);
    expect(tokens).toBe(1);
  });

  it("follows an album's next page only on api.spotify.com", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.startsWith("https://accounts.spotify.com/api/token")) {
        expect(init?.method).toBe("POST");
        expect(String(init?.body)).toContain("grant_type=client_credentials");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(
          `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
        );
        return jsonResponse({ access_token: "token-1", expires_in: 3600 });
      }
      if (href.startsWith("https://api.spotify.com/v1/albums/alb1?")) {
        return jsonResponse({
          artists: [{ name: "Radiohead" }],
          tracks: {
            items: [{ name: "Airbag", type: "track", uri: "spotify:track:air1", artists: [] }],
            next: "https://api.spotify.com/v1/albums/alb1/tracks?offset=1",
            total: 2,
          },
        });
      }
      if (href.startsWith("https://api.spotify.com/v1/albums/alb1/tracks")) {
        return jsonResponse({
          items: [{ id: "pa1", name: "Paranoid Android", type: "track", artists: [{ name: "Radiohead" }] }],
          next: null,
        });
      }
      throw new Error(`unexpected ${href}`);
    });
    const result = await client(fetchImpl as typeof fetch).resolve({ kind: "album", id: "alb1" });
    expect(result.tracks).toEqual([
      { title: "Airbag", artist: "Radiohead", uri: "spotify:track:air1" },
      { title: "Paranoid Android", artist: "Radiohead", uri: "spotify:track:pa1" },
    ]);
    expect(result.truncated).toBe(false);
  });
});
