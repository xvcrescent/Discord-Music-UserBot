import { entityLabel, type SoloistEntity, type SoloistState } from "../soloist/protocol.js";

/** Same wording as the YouTube version on main: `Now playing Artist — Title.` */
export function formatNowPlaying(item: Pick<SoloistEntity, "name" | "creators">): string {
  return `Now playing ${entityLabel(item)}.`;
}

/** Who gets the message: the DM channel of a user, or a known DM channel id. */
export interface NowPlayingRecipient {
  userId: string;
  /** DM channel id when it is known (for example the DM the user last wrote in). */
  dmChannelId: string | null;
}

export interface NowPlayingAnnouncerOptions {
  /** Is the bot in a Discord voice channel right now? */
  inVoice(): boolean;
  /** Is the Discord gateway logged in and ready? */
  discordReady(): boolean;
  recipient(): NowPlayingRecipient | null;
  /** Post the text in that DM. Resolve false or throw when it could not be sent. */
  send(recipient: NowPlayingRecipient, text: string): Promise<boolean>;
  /** How long a song started by a DM or side-chat command waits for that command's reply. */
  commandWindowMs?: number;
  /** How long a held startup announcement waits for the bot to be back in voice. */
  startupGraceMs?: number;
  now?(): number;
  setTimer?(fn: () => void, ms: number): { cancel(): void };
  log?(line: string): void;
}

type PendingReason = "startup" | "command" | "catch-up";

interface Pending {
  id: string;
  text: string;
  reason: PendingReason;
  createdAt: number;
}

function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

/**
 * Sends "Now playing …" to a DM whenever a new song starts on the Spotify device.
 *
 * - One message per song: a song is remembered by its Spotify URI, so pause/resume, seeks,
 *   and repeated state events never repeat it.
 * - The first playback state after the bot starts (or after Soloist reconnects) is the
 *   baseline. It is only announced when that song is playing and the bot is in voice.
 * - Songs started by a DM or side-chat command wait briefly for that command's reply. If the
 *   reply already names the song ("Playing X …", "Skipped. Next up: X."), nothing more is sent.
 * - Nothing is sent while the bot is not in voice or Discord is not connected.
 */
export class NowPlayingAnnouncer {
  private primed = false;
  private lastId: string | null = null;
  /** The last song that was announced, suppressed, or loaded at startup. Survives reconnects. */
  private lastHandledId: string | null = null;
  private pending: Pending | null = null;
  private timer: { cancel(): void } | null = null;
  private commandsInFlight = 0;
  private sawPlaybackState = false;
  /** Replies of commands that finished before Soloist reported the new song. */
  private recentReplies: { replies: readonly string[]; until: number } | null = null;

  constructor(private readonly options: NowPlayingAnnouncerOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * A DM or side-chat command that may change the song is about to run. Call the returned
   * function with the replies it produced, after they were sent.
   */
  beginCommand(): (replies: readonly string[]) => void {
    this.commandsInFlight += 1;
    let finished = false;
    return (replies) => {
      if (finished) return;
      finished = true;
      this.commandsInFlight -= 1;
      this.finishCommand(replies);
    };
  }

  private get commandActive(): boolean {
    return this.commandsInFlight > 0;
  }

  /** Soloist sent a full playback_state snapshot (it does this in reply to get_state on connect). */
  notePlaybackSnapshot(): void {
    this.sawPlaybackState = true;
  }

  /** The Soloist WebSocket dropped. The next snapshot is a baseline again, not a new song. */
  onSoloistDisconnected(): void {
    this.primed = false;
    this.sawPlaybackState = false;
    this.dropPending();
  }

  /** Call on every Soloist state change. */
  onState(state: SoloistState): void {
    const audible = state.loggedIn && state.isActive && (state.status === "playing" || state.status === "buffering");
    const item = audible ? state.item : null;
    const id = item?.uri || null;

    if (!this.primed) {
      // Wait for the first real playback snapshot. A bare auth/device event says nothing
      // about which song is loaded, so it must not become the baseline.
      if (!this.sawPlaybackState && !state.item) return;
      this.primed = true;
      // Remember the loaded song even when it is paused, so resuming it is not a "new song".
      this.lastId = state.loggedIn && state.item?.uri ? state.item.uri : id;
      // After a reconnect the same song may still be playing; it was already handled.
      if (item && state.status === "playing" && this.lastId !== this.lastHandledId) {
        this.announce(id!, item, this.commandActive ? "command" : "startup");
      }
      if (this.lastId) this.lastHandledId = this.lastId;
      return;
    }

    if (!id || !item) return; // paused, idle, or another device took over: remember the last song
    if (id === this.lastId) {
      this.tryFlush();
      return;
    }
    this.lastId = id;
    this.lastHandledId = id;
    this.dropPending();
    if (this.commandActive) {
      this.announce(id, item, "command");
      return;
    }
    if (this.recentReplies && this.now() <= this.recentReplies.until && this.coveredBy(formatNowPlaying(item), id, this.recentReplies.replies)) {
      this.recentReplies = null;
      return;
    }
    this.announce(id, item, "normal");
  }

  /** Call when the bot joins or rejoins voice. */
  onVoiceJoined(): void {
    this.tryFlush();
  }

  private announce(id: string, item: SoloistEntity, reason: PendingReason | "normal"): void {
    const text = formatNowPlaying(item);
    if (reason === "command") {
      this.hold({ id, text, reason: "command", createdAt: this.now() }, this.options.commandWindowMs ?? 8000);
      return;
    }
    if (reason === "startup") {
      if (this.canSend()) {
        void this.post(text);
      } else {
        this.hold({ id, text, reason: "startup", createdAt: this.now() }, this.options.startupGraceMs ?? 60_000);
      }
      return;
    }
    if (this.canSend()) {
      void this.post(text);
      return;
    }
    // Auto-join can follow a moment later when the song was started from the Spotify app.
    this.hold({ id, text, reason: "catch-up", createdAt: this.now() }, this.options.startupGraceMs ?? 60_000);
  }

  private coveredBy(text: string, id: string, replies: readonly string[]): boolean {
    const name = text.replace(/^Now playing /, "").replace(/\.$/, "");
    // Only replies that say the song is starting count ("Playing X …", "Skipped. Next up: X.").
    // "Queued X …" does not, because that song starts later.
    return replies.some(
      (reply) =>
        /(^|\n)Playing /.test(reply) || reply.includes("Next up: ")
          ? (name.length > 0 && reply.includes(name)) || (id.length > 0 && reply.includes(id))
          : false,
    );
  }

  private finishCommand(replies: readonly string[]): void {
    const pending = this.pending;
    if (pending?.reason === "command") {
      const covered = this.coveredBy(pending.text, pending.id, replies);
      this.dropPending();
      if (covered) return;
      this.deliver(pending.id, pending.text);
      return;
    }
    this.recentReplies = { replies, until: this.now() + (this.options.commandWindowMs ?? 8000) };
    this.tryFlush();
  }

  private deliver(id: string, text: string): void {
    if (this.canSend()) {
      void this.post(text);
      return;
    }
    // Auto-join may still be in progress after a DM play request.
    this.hold({ id, text, reason: "catch-up", createdAt: this.now() }, this.options.startupGraceMs ?? 60_000);
  }

  private canSend(): boolean {
    return this.options.inVoice() && this.options.discordReady() && this.options.recipient() !== null;
  }

  private async post(text: string): Promise<void> {
    const recipient = this.options.recipient();
    if (!recipient) return;
    try {
      const ok = await this.options.send(recipient, text);
      if (!ok) this.options.log?.("could not send the now-playing message");
    } catch (error) {
      this.options.log?.(`could not send the now-playing message: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private hold(pending: Pending, ms: number): void {
    this.dropPending();
    this.pending = pending;
    const setTimer = this.options.setTimer ?? defaultTimer;
    this.timer = setTimer(() => {
      this.timer = null;
      const held = this.pending;
      if (!held) return;
      this.pending = null;
      if (held.reason === "command") this.deliver(held.id, held.text);
      // startup / catch-up: the grace period ended without the bot getting into voice
    }, ms);
  }

  private tryFlush(): void {
    const held = this.pending;
    if (!held || held.reason === "command") return;
    if (held.id !== this.lastId) {
      this.dropPending();
      return;
    }
    if (!this.canSend()) return;
    this.dropPending();
    void this.post(held.text);
  }

  private dropPending(): void {
    this.timer?.cancel();
    this.timer = null;
    this.pending = null;
  }
}
