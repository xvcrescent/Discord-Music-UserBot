import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SpotifyTrack } from "./client.js";

export const SPOTIFY_USER_SCOPES = "user-library-read playlist-read-private";
export const SPOTIFY_REDIRECT_URI = "http://127.0.0.1:3000";

interface StoredUserAuth {
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  scope?: string;
}

export class SpotifyUserLibrary {
  private access: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly options: {
      clientId: string;
      clientSecret: string;
      tokenPath: string;
      fetchImpl?: typeof fetch;
      now?: () => number;
    },
  ) {}

  hasRefreshToken(): boolean {
    return Boolean(this.readStore()?.refreshToken);
  }

  authorizeUrl(state: string): string {
    const params = new URLSearchParams({
      client_id: this.options.clientId,
      response_type: "code",
      redirect_uri: SPOTIFY_REDIRECT_URI,
      scope: SPOTIFY_USER_SCOPES,
      state,
    });
    return `https://accounts.spotify.com/authorize?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<void> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: SPOTIFY_REDIRECT_URI,
    });
    const token = await this.tokenRequest(body);
    if (!token.refresh_token) {
      throw new Error("Spotify did not return a refresh token");
    }
    this.saveStore({
      refreshToken: token.refresh_token,
      accessToken: token.access_token,
      expiresAt: this.now() + token.expires_in * 1000,
      scope: token.scope,
    });
    this.access = { value: token.access_token, expiresAt: this.now() + token.expires_in * 1000 };
  }

  async savedTracks(maxTracks: number): Promise<{ tracks: SpotifyTrack[]; truncated: boolean; total: number }> {
    const tracks: SpotifyTrack[] = [];
    let offset = 0;
    let total = 0;
    let truncated = false;
    while (tracks.length < maxTracks) {
      const limit = Math.min(50, maxTracks - tracks.length);
      const url = `https://api.spotify.com/v1/me/tracks?limit=${limit}&offset=${offset}`;
      const page = await this.userGet(url);
      total = typeof page.total === "number" ? page.total : total;
      const items = Array.isArray(page.items) ? page.items : [];
      if (items.length === 0) break;
      for (const item of items) {
        if (!isRecord(item) || !isRecord(item.track)) continue;
        const track = toSpotifyTrack(item.track);
        if (track) tracks.push(track);
        if (tracks.length >= maxTracks) break;
      }
      offset += items.length;
      if (typeof page.next !== "string" || page.next.length === 0) break;
    }
    if (total > tracks.length) truncated = true;
    return { tracks, truncated, total };
  }

  private async userGet(url: string): Promise<Record<string, unknown>> {
    const run = async (retry: boolean): Promise<Record<string, unknown>> => {
      const token = await this.userAccessToken();
      const response = await this.fetchImpl()(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (response.status === 401 && retry) {
        this.access = null;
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

  private async userAccessToken(): Promise<string> {
    if (this.access && this.access.expiresAt > this.now() + 30_000) return this.access.value;
    const stored = this.readStore();
    if (!stored?.refreshToken) {
      throw new Error("Spotify is not signed in for your library yet.");
    }
    if (stored.accessToken && stored.expiresAt && stored.expiresAt > this.now() + 30_000) {
      this.access = { value: stored.accessToken, expiresAt: stored.expiresAt };
      return stored.accessToken;
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
    });
    const token = await this.tokenRequest(body);
    const refreshToken = token.refresh_token || stored.refreshToken;
    const expiresAt = this.now() + token.expires_in * 1000;
    this.saveStore({
      refreshToken,
      accessToken: token.access_token,
      expiresAt,
      scope: token.scope || stored.scope,
    });
    this.access = { value: token.access_token, expiresAt };
    return token.access_token;
  }

  private async tokenRequest(body: URLSearchParams): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  }> {
    const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString("base64");
    const response = await this.fetchImpl()("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });
    if (!response.ok) throw new Error(await spotifyError(response));
    const parsed: unknown = await response.json();
    if (!isRecord(parsed) || typeof parsed.access_token !== "string") {
      throw new Error("Spotify token response did not include an access token");
    }
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined,
      expires_in: typeof parsed.expires_in === "number" ? parsed.expires_in : 3600,
      scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
    };
  }

  private readStore(): StoredUserAuth | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.options.tokenPath, "utf8"));
      if (!isRecord(parsed) || typeof parsed.refreshToken !== "string" || !parsed.refreshToken) return null;
      return {
        refreshToken: parsed.refreshToken,
        accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken : undefined,
        expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined,
        scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
      };
    } catch {
      return null;
    }
  }

  private saveStore(value: StoredUserAuth): void {
    mkdirSync(dirname(this.options.tokenPath), { recursive: true });
    writeFileSync(this.options.tokenPath, JSON.stringify(value, null, 2), { mode: 0o600 });
  }

  private fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }
}

function toSpotifyTrack(raw: Record<string, unknown>): SpotifyTrack | null {
  if (typeof raw.type === "string" && raw.type !== "track") return null;
  const title = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!title) return null;
  const artists = Array.isArray(raw.artists)
    ? raw.artists
        .filter(isRecord)
        .map((artist) => (typeof artist.name === "string" ? artist.name : ""))
        .filter((name) => name.length > 0)
    : [];
  const artist = artists.join(", ");
  return { title, artist, searchQuery: artist ? `${artist} - ${title}` : title };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
