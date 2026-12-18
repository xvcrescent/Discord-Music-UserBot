import type { SpotifyTarget } from "../types.js";
import { readEmbeddedPlaylist } from "./embedPlaylist.js";

export interface SpotifyTrack {
  title: string;
  artist: string;
  /** spotify:track:<id>, or "" when Spotify did not return an id (local files). */
  uri: string;
}

interface SpotifyClientOptions {
  clientId: string;
  clientSecret: string;
  market?: string;
  maxTracks?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface RawArtist {
  name?: string;
}

interface RawTrack {
  id?: string;
  uri?: string;
  name?: string;
  type?: string;
  is_local?: boolean;
  artists?: RawArtist[];
}

/**
 * Spotify Web API lookups (client credentials): turns a song name into a track URI and
 * lists the tracks of an album or playlist so they can be queued. Audio comes from
 * Spotify Soloist, not from this client.
 */
export class SpotifyMetadata {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly market: string;
  private readonly maxTracks: number;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly options: SpotifyClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.market = options.market || "US";
    this.maxTracks = options.maxTracks ?? 50;
  }

  async searchTrack(query: string): Promise<SpotifyTrack | null> {
    const params = new URLSearchParams({
      q: query,
      type: "track",
      limit: "1",
      market: this.market,
    });
    const body = await this.getJson(`/v1/search?${params.toString()}`);
    const items = asTrackList(body.tracks);
    const first = items[0];
    return first ? toSpotifyTrack(first, null) : null;
  }

  /** Track search for the web player. Throws SpotifyApiError carrying the HTTP status. */
  async searchTracks(query: string, limit: number): Promise<SpotifySearchTrack[]> {
    const params = new URLSearchParams({
      q: query,
      type: "track",
      limit: String(limit),
      market: this.market,
    });
    let body: Record<string, unknown>;
    try {
      body = await this.getJson("/v1/search?" + params.toString());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = Number(message.match(/failed \((\d{3})\)/)?.[1] ?? 0);
      throw new SpotifyApiError(status, message);
    }
    const items = isRecord(body.tracks) && Array.isArray(body.tracks.items) ? body.tracks.items : [];
    const out: SpotifySearchTrack[] = [];
    for (const raw of items) {
      if (!isRecord(raw)) continue;
      const track = toSearchTrack(raw);
      if (track) out.push(track);
    }
    return out;
  }

  async resolve(target: SpotifyTarget): Promise<{ tracks: SpotifyTrack[]; truncated: boolean }> {
    if (target.kind === "track") {
      const body = await this.getJson(`/v1/tracks/${encodeURIComponent(target.id)}?market=${this.market}`);
      const track = toSpotifyTrack(asRawTrack(body), null);
      return { tracks: track ? [track] : [], truncated: false };
    }
    if (target.kind === "album") {
      return this.collectAlbum(target.id);
    }
    return this.collectPlaylist(target.id);
  }

  private async collectAlbum(id: string): Promise<{ tracks: SpotifyTrack[]; truncated: boolean }> {
    const album = await this.getJson(`/v1/albums/${encodeURIComponent(id)}?market=${this.market}`);
    const albumArtists = artistNames(album.artists);
    const tracks: SpotifyTrack[] = [];
    let page: Record<string, unknown> | null = isRecord(album.tracks) ? album.tracks : null;
    let truncated = false;
    while (page) {
      for (const item of asTrackList(page)) {
        if (tracks.length >= this.maxTracks) {
          truncated = true;
          break;
        }
        const track = toSpotifyTrack(item, albumArtists);
        if (track) tracks.push(track);
      }
      if (truncated) break;
      page = await this.nextPage(page.next);
    }
    if (!truncated && pageHasMore(album.tracks, tracks.length, this.maxTracks)) truncated = true;
    return { tracks, truncated };
  }

  private async collectPlaylist(id: string): Promise<{ tracks: SpotifyTrack[]; truncated: boolean }> {
    try {
      return await this.collectPlaylistFromApi(id);
    } catch (error) {
      // Client-credentials apps are forbidden from the playlist tracks API.
      // The public embed page still lists the tracks for public playlists.
      const embedded = await readEmbeddedPlaylist(id, this.maxTracks, this.fetchImpl);
      if (embedded) return embedded;
      throw error;
    }
  }

  private async collectPlaylistFromApi(id: string): Promise<{ tracks: SpotifyTrack[]; truncated: boolean }> {
    const tracks: SpotifyTrack[] = [];
    let truncated = false;
    let page: Record<string, unknown> | null = await this.getJson(
      `/v1/playlists/${encodeURIComponent(id)}/tracks?limit=50&market=${encodeURIComponent(this.market)}`,
    );
    while (page) {
      const items = Array.isArray(page.items) ? page.items : [];
      for (const item of items) {
        if (tracks.length >= this.maxTracks) {
          truncated = true;
          break;
        }
        if (!isRecord(item)) continue;
        const raw = item.track;
        if (!isRecord(raw)) continue;
        const track = toSpotifyTrack(asRawTrack(raw), null);
        if (track) tracks.push(track);
      }
      if (truncated) break;
      page = await this.nextPage(page.next);
      if (page && tracks.length >= this.maxTracks) {
        truncated = true;
        break;
      }
    }
    return { tracks, truncated };
  }

  private async nextPage(next: unknown): Promise<Record<string, unknown> | null> {
    if (typeof next !== "string" || next.length === 0) return null;
    const url = new URL(next);
    if (url.protocol !== "https:" || url.hostname !== "api.spotify.com") {
      throw new Error("Spotify returned a next page outside api.spotify.com");
    }
    return this.getAbsolute(url.toString());
  }

  private async getJson(path: string): Promise<Record<string, unknown>> {
    return this.getAbsolute(`https://api.spotify.com${path}`);
  }

  private async getAbsolute(url: string): Promise<Record<string, unknown>> {
    const run = async (retry: boolean): Promise<Record<string, unknown>> => {
      const token = await this.accessToken();
      const response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (response.status === 401 && retry) {
        this.token = null;
        return run(false);
      }
      if (!response.ok) {
        throw new Error(await spotifyError(response));
      }
      const body: unknown = await response.json();
      if (!isRecord(body)) throw new Error("Spotify returned a response that was not an object");
      return body;
    };
    return run(true);
  }

  private async accessToken(): Promise<string> {
    const now = this.now();
    if (this.token && this.token.expiresAt > now + 30_000) return this.token.value;
    const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString("base64");
    const response = await this.fetchImpl("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
    });
    if (!response.ok) throw new Error(await spotifyError(response));
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.access_token !== "string") {
      throw new Error("Spotify token response did not include an access token");
    }
    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
    this.token = { value: body.access_token, expiresAt: now + expiresIn * 1000 };
    return this.token.value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRawTrack(value: Record<string, unknown>): RawTrack {
  return value as RawTrack;
}

function asTrackList(value: unknown): RawTrack[] {
  if (!isRecord(value) || !Array.isArray(value.items)) return [];
  return value.items.filter(isRecord).map(asRawTrack);
}

function artistNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((artist) => (typeof artist.name === "string" ? artist.name : ""))
    .filter((name) => name.length > 0);
}

function toSpotifyTrack(raw: RawTrack, fallbackArtists: string[] | null): SpotifyTrack | null {
  if (raw.type && raw.type !== "track") return null;
  const title = raw.name?.trim() ?? "";
  if (!title) return null;
  const artists = artistNames(raw.artists);
  const artist = (artists.length > 0 ? artists : fallbackArtists ?? []).join(", ");
  return { title, artist, uri: trackUri(raw) };
}

export function trackUri(raw: { id?: unknown; uri?: unknown }): string {
  if (typeof raw.uri === "string" && /^spotify:track:[A-Za-z0-9]+$/.test(raw.uri)) return raw.uri;
  if (typeof raw.id === "string" && /^[A-Za-z0-9]+$/.test(raw.id)) return `spotify:track:${raw.id}`;
  return "";
}

/** Readable name for replies. */
export function spotifyTrackLabel(track: Pick<SpotifyTrack, "title" | "artist">): string {
  return track.artist ? `${track.artist} — ${track.title}` : track.title;
}

function pageHasMore(tracks: unknown, collected: number, max: number): boolean {
  if (!isRecord(tracks)) return false;
  const total = typeof tracks.total === "number" ? tracks.total : collected;
  return total > collected && collected >= max;
}

async function spotifyError(response: Response): Promise<string> {
  let detail = "";
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
      detail = `: ${body.error.message}`;
    } else if (isRecord(body) && typeof body.error_description === "string") {
      detail = `: ${body.error_description}`;
    }
  } catch {
    detail = "";
  }
  return `Spotify request failed (${response.status})${detail}`;
}

export class SpotifyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SpotifyApiError";
  }
}

export interface SpotifySearchTrack {
  id: string;
  uri: string;
  url: string | null;
  title: string;
  artists: string[];
  album: string | null;
  albumUri: string | null;
  durationMs: number | null;
  artworkUrl: string | null;
  artwork: { url: string; width: number | null; height: number | null } | null;
  explicit: boolean;
}

function toSearchTrack(raw: Record<string, unknown>): SpotifySearchTrack | null {
  if (typeof raw.type === "string" && raw.type !== "track") return null;
  const uri = trackUri(raw);
  const title = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!uri || !title) return null;
  const id = uri.slice("spotify:track:".length);
  const album = isRecord(raw.album) ? raw.album : null;
  let artwork: SpotifySearchTrack["artwork"] = null;
  if (album && Array.isArray(album.images)) {
    const images = album.images.filter(isRecord).filter((img) => typeof img.url === "string" && img.url);
    // Prefer a medium image (~300px), else the first one.
    const pick =
      images.find((img) => typeof img.width === "number" && img.width >= 200 && img.width <= 400) ?? images[0];
    if (pick) {
      artwork = {
        url: pick.url as string,
        width: typeof pick.width === "number" ? pick.width : null,
        height: typeof pick.height === "number" ? pick.height : null,
      };
    }
  }
  return {
    id,
    uri,
    url: "https://open.spotify.com/track/" + id,
    title,
    artists: artistNames(raw.artists),
    album: album && typeof album.name === "string" ? album.name : null,
    albumUri: album && typeof album.uri === "string" ? album.uri : null,
    durationMs: typeof raw.duration_ms === "number" ? raw.duration_ms : null,
    artworkUrl: artwork?.url ?? null,
    artwork,
    explicit: raw.explicit === true,
  };
}
