import type { SpotifyTarget } from "../types.js";

const HTTP_TARGET =
  /open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist)\/([A-Za-z0-9]+)/i;
const URI_TARGET = /spotify:(track|album|playlist):([A-Za-z0-9]+)/i;

/**
 * Pull a Spotify track, album, or playlist out of a DM.
 * Plain song names, YouTube links, and other Spotify paths (artist, user) return null.
 */
export function detectSpotifyTarget(text: string): SpotifyTarget | null {
  const http = HTTP_TARGET.exec(text);
  if (http?.[1] && http[2]) {
    return { kind: http[1].toLowerCase() as SpotifyTarget["kind"], id: http[2] };
  }
  const uri = URI_TARGET.exec(text);
  if (uri?.[1] && uri[2]) {
    return { kind: uri[1].toLowerCase() as SpotifyTarget["kind"], id: uri[2] };
  }
  return null;
}

/** A web link that is not a Spotify track, album, or playlist (YouTube, artist pages, other sites…). */
export function isOtherLink(text: string): boolean {
  const trimmed = text.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) && detectSpotifyTarget(trimmed) === null;
}
