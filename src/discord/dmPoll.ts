// DMs are handled only live from the gateway; nothing here lists or polls DM channels.
// The REST helper below reads a voice channel's side chat (VOICE_CHAT_POLL).
interface DiscordMessage {
  id?: string;
  content?: string;
  author?: { id?: string; bot?: boolean } | null;
}

export class SeenMessageIds {
  private readonly seen = new Set<string>();

  has(id: string): boolean {
    return this.seen.has(id);
  }

  add(id: string): void {
    if (!id) return;
    this.seen.add(id);
    if (this.seen.size > 500) {
      const oldest = this.seen.values().next().value;
      if (oldest) this.seen.delete(oldest);
    }
  }
}

/** Milliseconds since the Discord epoch encoded in a snowflake id, as a Unix time. */
export function snowflakeTime(id: string): number {
  try {
    return Number(BigInt(id) >> 22n) + 1420070400000;
  } catch {
    return 0;
  }
}

export interface PolledChannelMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorBot: boolean;
  content: string;
}

/** Recent messages of one channel, oldest first. Returns null when Discord refuses (permissions, rate limit). */
export async function fetchRecentChannelMessages(
  token: string,
  channelId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ messages: PolledChannelMessage[] } | { error: number; retryAfterMs?: number }> {
  const headers = { Authorization: token, "User-Agent": "Mozilla/5.0" };
  const response = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages?limit=10`, { headers });
  if (!response.ok) {
    const retry = Number(response.headers?.get?.("retry-after"));
    return { error: response.status, retryAfterMs: Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined };
  }
  const raw = (await response.json()) as DiscordMessage[];
  const messages: PolledChannelMessage[] = [];
  for (const message of raw) {
    if (!message.id || !message.author?.id) continue;
    messages.push({
      id: message.id,
      channelId,
      authorId: message.author.id,
      authorBot: Boolean(message.author.bot),
      content: message.content ?? "",
    });
  }
  messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  return { messages };
}
