const PLAYLIST_URL =
  /https?:\/\/(?:www\.|m\.|music\.)?youtube\.com\/playlist\?[^\s]*\blist=([A-Za-z0-9_-]+)/i;

/**
 * A YouTube or YouTube Music playlist link.
 * A watch URL that merely includes a list= parameter is left as a single video.
 */
export function detectYoutubePlaylist(text: string): string | null {
  const match = PLAYLIST_URL.exec(text);
  if (!match?.[1]) return null;
  return `https://www.youtube.com/playlist?list=${match[1]}`;
}
