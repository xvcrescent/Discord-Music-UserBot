/**
 * Groups "Couldn't play" messages. One failed track still gets its own short message, but when
 * several fail in a row (a blocked YouTube fails every track the same way) the channel gets a
 * single message instead of one per track.
 *
 * Failures are held until the pause message arrives, the next track starts, or nothing more has
 * failed for `delayMs`, whichever comes first.
 */
export interface FailedTrack {
  replyChannelId: string;
  label: string;
}

export interface FailureReporterDeps {
  send: (channelId: string, text: string) => void;
  /** Starts a timer. Defaults to setTimeout. */
  schedule?: (callback: () => void, ms: number) => { cancel: () => void };
  delayMs?: number;
}

interface Pending {
  labels: string[];
  reasons: string[];
  timer: { cancel: () => void } | null;
}

const MAX_NAMED = 2;
const MAX_REASONS = 2;

export function formatFailures(labels: readonly string[], reasons: readonly string[], paused: boolean): string {
  const unique = [...new Set(reasons)].slice(0, MAX_REASONS);
  const why = unique.join(" / ");
  if (labels.length === 1 && !paused) return `Couldn't play ${labels[0]}. ${why}`;
  const named = labels.slice(0, MAX_NAMED).join(", ");
  const more = labels.length > MAX_NAMED ? `, +${labels.length - MAX_NAMED} more` : "";
  const head = `Couldn't play ${labels.length} track${labels.length === 1 ? "" : "s"} in a row (${named}${more}). ${why}`;
  return paused ? `${head} Paused. Send resume or skip to continue.` : head;
}

export function createFailureReporter(deps: FailureReporterDeps) {
  const delayMs = deps.delayMs ?? 30_000;
  const schedule =
    deps.schedule ??
    ((callback: () => void, ms: number) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return { cancel: () => clearTimeout(handle) };
    });
  const pending = new Map<string, Pending>();

  const take = (channelId: string): Pending | null => {
    const entry = pending.get(channelId);
    if (!entry) return null;
    entry.timer?.cancel();
    pending.delete(channelId);
    return entry;
  };

  const flush = (channelId: string, paused = false): void => {
    const entry = take(channelId);
    if (!entry || entry.labels.length === 0) {
      if (paused) deps.send(channelId, "Paused after several tracks failed. Send resume or skip to continue.");
      return;
    }
    deps.send(channelId, formatFailures(entry.labels, entry.reasons, paused));
  };

  return {
    /** A track failed. `reason` is the short public text. */
    fail(track: FailedTrack, reason: string): void {
      const entry = pending.get(track.replyChannelId) ?? { labels: [], reasons: [], timer: null };
      entry.labels.push(track.label);
      entry.reasons.push(reason);
      entry.timer?.cancel();
      entry.timer = schedule(() => flush(track.replyChannelId), delayMs);
      pending.set(track.replyChannelId, entry);
    },
    /** The player paused after too many failures: send everything held as one message. */
    paused(channelId: string): void {
      flush(channelId, true);
    },
    /** Something played, or the user did something: report what failed before it. */
    flush(channelId: string): void {
      flush(channelId);
    },
    pendingCount(channelId: string): number {
      return pending.get(channelId)?.labels.length ?? 0;
    },
  };
}
