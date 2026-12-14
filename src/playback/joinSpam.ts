import { channelKey, type VoicePresence } from "../types.js";

/** Stay this long in the target channel, with no move, and join spam is done. */
export const JOIN_SPAM_STABLE_MS = 5_000;
/** Wait this long after seeing the bot is out of the channel before rejoining. */
export const JOIN_SPAM_DEBOUNCE_MS = 350;
/** After a join that resolved, give the gateway this long to confirm before trying again. */
export const JOIN_SPAM_SETTLE_MS = 1_500;
/** Give up after this long, or after this many join attempts, whichever comes first. */
export const JOIN_SPAM_MAX_MS = 120_000;
export const JOIN_SPAM_MAX_ATTEMPTS = 60;
/** Safety re-check in case a voice state event is missed. Reads the local cache only. */
export const JOIN_SPAM_TICK_MS = 1_000;

export interface JoinSpamDeps {
  now(): number;
  schedule(ms: number, fn: () => void): { cancel(): void };
  /** Where the requester is now: the followed server first, else their only voice channel. */
  userPresence(userId: string, guildId: string): VoicePresence | null;
  /** The voice channel this account is in (per the gateway) in that server, or null. */
  botChannelId(guildId: string): string | null;
  /** fresh = full leave and join (the first try); otherwise a quick move or reconnect. */
  join(presence: VoicePresence, fresh: boolean): Promise<void>;
  log?(line: string): void;
}

/** What the DM handler needs. */
export interface JoinSpamControl {
  start(userId: string, presence: VoicePresence): void;
  /** True when join spam was running. */
  stop(): boolean;
}

export type JoinSpamEnd = "success" | "timeout" | "attempts" | "user-left";

interface Run {
  userId: string;
  target: VoicePresence;
  say: (text: string) => void;
  startedAt: number;
  attempts: number;
  failures: number;
  inFlight: boolean;
  nextAllowedAt: number;
  stable: { cancel(): void } | null;
  attemptTimer: { cancel(): void } | null;
  tick: { cancel(): void } | null;
}

/** How long to wait after a failed join. Honors Discord's retry_after and backs off on 429s. */
export function joinFailureDelayMs(error: unknown, failures: number): number {
  const text = error instanceof Error ? error.message : String(error);
  const retry = text.match(/retry[_\s-]?after\D{0,4}(\d+(?:\.\d+)?)/i);
  if (retry) return Math.min(15_000, Math.ceil(Number(retry[1]) * 1000) + 250);
  if (/\b429\b|rate.?limit/i.test(text)) return Math.min(10_000, 2_000 * Math.max(1, failures));
  return Math.min(4_000, 500 * 2 ** Math.max(0, failures - 1));
}

function where(presence: VoicePresence): string {
  return `${presence.channelName} in ${presence.guildName}`;
}

export function joinSpamStartText(presence: VoicePresence): string {
  return `Join spam on. I'll keep rejoining you in ${where(presence)} until I stay 5 seconds. Send join spam stop to cancel.`;
}

export function joinSpamEndText(reason: JoinSpamEnd, presence: VoicePresence): string {
  switch (reason) {
    case "success":
      return `In ${where(presence)} and staying. Join spam is off.`;
    case "timeout":
      return "Join spam gave up after 2 minutes. Send join spam to try again.";
    case "attempts":
      return "Join spam gave up after 60 tries. Send join spam to try again.";
    case "user-left":
      return "You left voice, so join spam is off.";
  }
}

/**
 * Rejoin the requester every time this account is moved or disconnected out of their voice
 * channel, until it has stayed in that channel for JOIN_SPAM_STABLE_MS. One run at a time.
 */
export class JoinSpam {
  private run: Run | null = null;

  constructor(private readonly deps: JoinSpamDeps) {}

  /** Starts (or restarts) a run. `say` receives the success and give-up messages. */
  begin(userId: string, presence: VoicePresence, say: (text: string) => void): void {
    this.end(null);
    const run: Run = {
      userId,
      target: presence,
      say,
      startedAt: this.deps.now(),
      attempts: 0,
      failures: 0,
      inFlight: false,
      nextAllowedAt: 0,
      stable: null,
      attemptTimer: null,
      tick: null,
    };
    this.run = run;
    this.deps.log?.(`join spam started for ${channelKey(presence)}`);
    this.armTick(run);
    // First try is the normal join (full leave and join); evaluate() would skip it if we are
    // already in the channel, and then the 5 second timer decides.
    this.evaluate(true);
  }

  active(): boolean {
    return this.run !== null;
  }

  stop(): boolean {
    if (!this.run) return false;
    this.deps.log?.("join spam cancelled");
    this.end(null);
    return true;
  }

  /** Call on every voice state change (cheap). */
  notify(): void {
    this.evaluate(false);
  }

  private armTick(run: Run): void {
    run.tick = this.deps.schedule(JOIN_SPAM_TICK_MS, () => {
      if (this.run !== run) return;
      this.evaluate(false);
      if (this.run === run) this.armTick(run);
    });
  }

  private end(reason: JoinSpamEnd | null): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.stable?.cancel();
    run.attemptTimer?.cancel();
    run.tick?.cancel();
    if (reason) {
      this.deps.log?.(`join spam ended: ${reason} after ${run.attempts} attempt(s)`);
      try {
        run.say(joinSpamEndText(reason, run.target));
      } catch {
        // a failed reply must not break the bot
      }
    }
  }

  private evaluate(first: boolean): void {
    const run = this.run;
    if (!run) return;
    try {
      this.evaluateRun(run, first);
    } catch (error) {
      this.deps.log?.(`join spam check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private evaluateRun(run: Run, first: boolean): void {
    const now = this.deps.now();
    if (now - run.startedAt >= JOIN_SPAM_MAX_MS) return this.end("timeout");
    const user = this.deps.userPresence(run.userId, run.target.guildId);
    if (!user) return this.end("user-left");
    run.target = user;

    const inChannel = this.deps.botChannelId(user.guildId) === user.channelId;
    if (inChannel && !first) {
      run.nextAllowedAt = 0; // the gateway confirmed the move, so there is nothing left to wait for
      run.attemptTimer?.cancel();
      run.attemptTimer = null;
      if (!run.stable) {
        run.stable = this.deps.schedule(JOIN_SPAM_STABLE_MS, () => {
          run.stable = null;
          if (this.run !== run) return;
          const target = this.deps.userPresence(run.userId, run.target.guildId) ?? run.target;
          if (this.deps.botChannelId(target.guildId) === target.channelId) {
            run.target = target;
            this.end("success");
          } else {
            this.evaluate(false);
          }
        });
      }
      return;
    }

    // Out of the channel (or the very first, forced join): the 5 second clock restarts.
    run.stable?.cancel();
    run.stable = null;
    if (run.inFlight || run.attemptTimer) return;
    if (run.attempts >= JOIN_SPAM_MAX_ATTEMPTS) return this.end("attempts");
    const wait = first ? 0 : Math.max(JOIN_SPAM_DEBOUNCE_MS, run.nextAllowedAt - now);
    run.attemptTimer = this.deps.schedule(wait, () => {
      run.attemptTimer = null;
      void this.attempt(run);
    });
  }

  private async attempt(run: Run): Promise<void> {
    if (this.run !== run) return;
    run.attempts += 1;
    run.inFlight = true;
    const fresh = run.attempts === 1;
    this.deps.log?.(`join spam attempt ${run.attempts}/${JOIN_SPAM_MAX_ATTEMPTS} -> ${channelKey(run.target)}${fresh ? " (fresh)" : ""}`);
    try {
      await this.deps.join(run.target, fresh);
      run.failures = 0;
      run.nextAllowedAt = this.deps.now() + JOIN_SPAM_SETTLE_MS;
    } catch (error) {
      run.failures += 1;
      const delay = joinFailureDelayMs(error, run.failures);
      run.nextAllowedAt = this.deps.now() + delay;
      this.deps.log?.(`join spam attempt failed (retry in ${delay} ms): ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      run.inFlight = false;
    }
    if (this.run === run) this.evaluate(false);
  }
}
