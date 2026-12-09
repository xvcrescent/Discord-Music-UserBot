/**
 * Phrases that mean the signed-in Spotify user's Liked Songs,
 * not a song search. Optional leading play is stripped by the caller
 * or included here.
 */
const LIKED_PHRASES = new Set([
  "liked songs",
  "likes songs",
  "liked song",
  "likes song",
  "my liked songs",
  "my likes songs",
  "my liked song",
  "my likes",
]);

export function isLikedSongsQuery(raw: string): boolean {
  const text = raw.trim().toLowerCase().replace(/^[!.]\s*/, "").replace(/\s+/g, " ");
  const withoutPlay = text.replace(/^play\s+/, "");
  if (LIKED_PHRASES.has(withoutPlay)) return true;
  return /^(?:https?:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?collection\/tracks\/?(?:\?\S*)?|spotify:collection:tracks)$/i.test(
    withoutPlay,
  );
}
