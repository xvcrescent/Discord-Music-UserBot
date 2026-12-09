import type { SpotifyTrack } from "./client.js";

const NEXT_DATA = /<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s;

/**
 * Public Spotify embed pages include the playlist track list even when the
 * Web API playlist endpoint returns 403 for client-credentials tokens.
 */
export async function readEmbeddedPlaylist(
  id: string,
  maxTracks: number,
  fetchImpl: typeof fetch,
): Promise<{ tracks: SpotifyTrack[]; truncated: boolean } | null> {
  const url = `https://open.spotify.com/embed/playlist/${encodeURIComponent(id)}`;
  const response = await fetchImpl(url, {
    headers: {
      Accept: "text/html",
      "User-Agent": "Mozilla/5.0",
    },
  });
  if (!response.ok) return null;
  const html = await response.text();
  const match = NEXT_DATA.exec(html);
  if (!match?.[1]) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const list = trackList(parsed);
  if (!list) return null;
  const tracks: SpotifyTrack[] = [];
  for (const item of list) {
    if (tracks.length >= maxTracks) break;
    const track = embedTrack(item);
    if (track) tracks.push(track);
  }
  if (tracks.length === 0) return null;
  return { tracks, truncated: list.length > tracks.length };
}

function trackList(parsed: unknown): unknown[] | null {
  if (!isRecord(parsed)) return null;
  const props = parsed.props;
  if (!isRecord(props)) return null;
  const pageProps = props.pageProps;
  if (!isRecord(pageProps)) return null;
  const state = pageProps.state;
  if (!isRecord(state)) return null;
  const data = state.data;
  if (!isRecord(data)) return null;
  const entity = data.entity;
  if (!isRecord(entity)) return null;
  if (entity.type !== "playlist") return null;
  return Array.isArray(entity.trackList) ? entity.trackList : null;
}

function embedTrack(item: unknown): SpotifyTrack | null {
  if (!isRecord(item)) return null;
  if (typeof item.entityType === "string" && item.entityType !== "track") return null;
  const title = typeof item.title === "string" ? item.title.trim() : "";
  if (!title) return null;
  const artist = typeof item.subtitle === "string" ? item.subtitle.replace(/\s+/g, " ").trim() : "";
  const uri = typeof item.uri === "string" && /^spotify:track:[A-Za-z0-9]+$/.test(item.uri) ? item.uri : "";
  return { title, artist, uri };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
