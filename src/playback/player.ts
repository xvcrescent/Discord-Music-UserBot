import { channelKey, type Track, type VoicePresence } from "../types.js";

export interface PlaybackHandle {
  done: Promise<"finished" | "stopped">;
  pause(): void;
  resume(): void;
  stop(): void;
  cleanup(): Promise<void>;
}

export interface PlayerDeps {
  idleMs: number;
  join(presence: VoicePresence): Promise<void>;
  leave(): Promise<void>;
  start(track: Track, ctx: { signal: AbortSignal }): Promise<PlaybackHandle>;
  schedule(ms: number, fn: () => void): { cancel(): void };
  onStart(track: Track): void;
  onError(track: Track, error: unknown): void;
  onLeave(presence: VoicePresence): void;
}

export interface RequestResult {
  started: Track | null;
  queued: Track[];
  position: number;
}

const MAX_CONSECUTIVE_FAILURES = 5;

interface ChannelState {
  presence: VoicePresence;
  upcoming: Track[];
  current: Track | null;
  paused: boolean;
  idle: { cancel(): void } | null;
  handle: PlaybackHandle | null;
  abort: AbortController | null;
  generation: number;
  halt: boolean;
  failures: number;
  pumping: boolean;
}

/**
 * One queue per voice channel, and a single active voice connection.
 * Asking to play somewhere else suspends the previous channel's queue
 * (the interrupted track goes back to the front) and moves playback.
 */
export class Player {
  private readonly channels = new Map<string, ChannelState>();
  private activeKey: string | null = null;

  constructor(private readonly deps: PlayerDeps) {}

  sessions(): VoicePresence[] {
    return [...this.channels.values()].map((state) => state.presence);
  }

  currentChannelKey(): string | null {
    return this.activeKey;
  }

  view(key: string): {
    presence: VoicePresence;
    current: Track | null;
    upcoming: Track[];
    paused: boolean;
    halt: boolean;
    audioActive: boolean;
  } | null {
    const state = this.channels.get(key);
    if (!state) return null;
    return {
      presence: state.presence,
      current: state.current,
      upcoming: [...state.upcoming],
      paused: state.paused,
      halt: state.halt,
      audioActive: state.handle !== null,
    };
  }

  request(presence: VoicePresence, tracks: Track[]): RequestResult {
    if (tracks.length === 0) return { started: null, queued: [], position: 0 };
    const key = channelKey(presence);
    const state = this.ensure(key, presence);
    state.presence = presence;
    state.halt = false;
    const busy = state.current !== null || state.pumping;
    const position = (state.current ? 1 : 0) + state.upcoming.length + 1;
    if (!busy) {
      const [first, ...rest] = tracks;
      state.upcoming.push(first!, ...rest);
      this.kick(key, state);
      return { started: first!, queued: rest, position: 1 };
    }
    state.upcoming.push(...tracks);
    return { started: null, queued: tracks, position };
  }

  skip(key: string): { status: "empty" } | { status: "absent" } | { status: "skipped"; next: Track | null } {
    const state = this.channels.get(key);
    if (!state) return { status: "absent" };
    const next = state.upcoming[0] ?? null;
    if (!state.current && !next) return { status: "empty" };
    state.paused = false;
    state.halt = false;
    if (!state.current) {
      this.kick(key, state);
      return { status: "skipped", next };
    }
    this.interrupt(state);
    return { status: "skipped", next };
  }

  stop(key: string): "stopped" | "absent" {
    const state = this.channels.get(key);
    if (!state) return "absent";
    state.halt = true;
    state.paused = false;
    state.upcoming = [];
    state.current = null;
    state.generation += 1;
    state.pumping = false;
    this.interrupt(state);
    this.clearIdle(state);
    this.armIdle(key, state);
    return "stopped";
  }

  async leave(key: string): Promise<"left" | "absent"> {
    const state = this.channels.get(key);
    if (!state && this.activeKey !== key) return "absent";
    if (state) {
      state.halt = true;
      state.upcoming = [];
      state.current = null;
      state.generation += 1;
      this.clearIdle(state);
      this.interrupt(state);
      this.channels.delete(key);
    }
    if (this.activeKey === key) {
      this.activeKey = null;
      await this.deps.leave();
    }
    return "left";
  }

  pause(key: string): "paused" | "already" | "empty" | "absent" {
    const state = this.channels.get(key);
    if (!state) return "absent";
    if (!state.current && state.upcoming.length === 0) return "empty";
    if (state.paused) return "already";
    state.paused = true;
    state.handle?.pause();
    return "paused";
  }

  resume(key: string): "resumed" | "already" | "empty" | "absent" {
    const state = this.channels.get(key);
    if (!state) return "absent";
    if (!state.paused) return state.current || state.upcoming.length > 0 ? "already" : "empty";
    state.paused = false;
    if (state.handle) {
      state.handle.resume();
      return "resumed";
    }
    if (!state.pumping && (state.current || state.upcoming.length > 0)) this.kick(key, state);
    return "resumed";
  }

  removePositions(
    key: string,
    positions: readonly number[],
  ): {
    status: "absent" | "empty" | "ok";
    removed: { position: number; track: Track }[];
    invalid: number[];
  } {
    const state = this.channels.get(key);
    if (!state) return { status: "absent", removed: [], invalid: [] };
    const listed = state.current ? [state.current, ...state.upcoming] : [...state.upcoming];
    if (listed.length === 0) return { status: "empty", removed: [], invalid: [] };

    const unique = [...new Set(positions)];
    const invalid = unique.filter((position) => !Number.isInteger(position) || position < 1 || position > listed.length);
    const valid = unique
      .filter((position) => Number.isInteger(position) && position >= 1 && position <= listed.length)
      .sort((a, b) => a - b);
    if (valid.length === 0) return { status: "ok", removed: [], invalid };

    const removed = valid.map((position) => ({ position, track: listed[position - 1]! }));
    const removeCurrent = Boolean(state.current) && valid.includes(1);
    const drop = new Set(valid);

    const keptUpcoming: Track[] = [];
    const upcomingOffset = state.current ? 1 : 0;
    state.upcoming.forEach((track, index) => {
      const position = index + 1 + upcomingOffset;
      if (!drop.has(position)) keptUpcoming.push(track);
    });
    state.upcoming = keptUpcoming;

    if (removeCurrent) {
      state.paused = false;
      state.halt = false;
      this.interrupt(state);
    }
    return { status: "ok", removed, invalid };
  }

  /**
   * Restart the track that should be playing, from seekSeconds.
   * Used when the voice media socket dies but the song is not finished.
   */
  replay(
    presence: VoicePresence,
    track: Track,
    upcoming: Track[],
    seekSeconds: number,
  ): void {
    const key = channelKey(presence);
    const state = this.ensure(key, presence);
    state.presence = presence;
    state.halt = false;
    state.paused = false;
    const restarted = { ...track, seekSeconds, announce: false };
    state.upcoming = [restarted, ...upcoming.filter((item) => item !== track)];
    state.current = null;
    state.generation += 1;
    state.pumping = false;
    this.interrupt(state);
    this.kick(key, state);
  }

  /**
   * Move the active (or only queued) session onto another voice channel
   * without clearing the current track or upcoming songs.
   */
  transferTo(presence: VoicePresence): void {
    const toKey = channelKey(presence);
    const fromKey =
      this.activeKey ??
      [...this.channels.entries()].find(([, state]) => Boolean(state.current || state.upcoming.length))?.[0] ??
      null;
    if (!fromKey) {
      this.ensure(toKey, presence);
      return;
    }
    const state = this.channels.get(fromKey);
    if (!state) {
      this.ensure(toKey, presence);
      return;
    }
    if (fromKey === toKey) {
      state.presence = presence;
      return;
    }
    const existing = this.channels.get(toKey);
    if (existing && existing !== state) {
      existing.generation += 1;
      existing.pumping = false;
      this.interrupt(existing);
      this.channels.delete(toKey);
    }
    state.generation += 1;
    state.pumping = false;
    this.interrupt(state);
    this.channels.delete(fromKey);
    state.presence = presence;
    this.channels.set(toKey, state);
    if (this.activeKey === fromKey) this.activeKey = toKey;
  }

  /** Disconnect from voice without clearing the current track or queue. */
  async leaveVoiceKeepQueue(): Promise<void> {
    const key = this.activeKey;
    if (key) {
      const state = this.channels.get(key);
      if (state) {
        this.clearIdle(state);
        state.generation += 1;
        state.pumping = false;
        this.interrupt(state);
      }
      this.activeKey = null;
    }
    await this.deps.leave();
  }

  /**
   * Join a voice channel without starting a track.
   * An empty queue uses the normal idle-leave timer, not an immediate leave.
   */
  async joinIdle(presence: VoicePresence): Promise<void> {
    this.transferTo(presence);
    const key = channelKey(presence);
    const state = this.ensure(key, presence);
    await this.deps.join(presence);
    this.activeKey = key;
    if (!state.current && state.upcoming.length === 0 && !state.pumping) {
      this.armIdle(key, state);
    }
  }

  private ensure(key: string, presence: VoicePresence): ChannelState {
    const existing = this.channels.get(key);
    if (existing) return existing;
    const created: ChannelState = {
      presence,
      upcoming: [],
      current: null,
      paused: false,
      idle: null,
      handle: null,
      abort: null,
      generation: 0,
      halt: false,
      failures: 0,
      pumping: false,
    };
    this.channels.set(key, created);
    return created;
  }

  private kick(key: string, state: ChannelState): void {
    if (state.pumping) return;
    state.generation += 1;
    const generation = state.generation;
    state.pumping = true;
    void this.pump(key, generation)
      .catch((error) => {
        console.error("[player] pump failed", error);
      })
      .finally(() => {
        if (state.generation === generation) state.pumping = false;
      });
  }

  private interrupt(state: ChannelState): void {
    state.abort?.abort();
    state.handle?.stop();
  }

  private async pump(key: string, generation: number): Promise<void> {
    const state = this.channels.get(key);
    if (!state || state.generation !== generation) {
      if (state) this.idleIfStopped(key, state);
      return;
    }
    if (state.halt) {
      this.armIdle(key, state);
      return;
    }
    if (state.paused) return;

    if (this.activeKey && this.activeKey !== key) {
      this.suspend(this.activeKey);
    }

    const next = state.upcoming.shift() ?? null;
    if (!next) {
      state.current = null;
      this.armIdle(key, state);
      return;
    }
    this.clearIdle(state);
    state.current = next;

    try {
      await this.deps.join(state.presence);
    } catch (error) {
      if (state.generation !== generation) return;
      state.upcoming.unshift(next);
      state.current = null;
      state.halt = true;
      this.deps.onError(next, error);
      return;
    }
    if (state.generation !== generation) return;
    this.activeKey = key;

    const attempt = new AbortController();
    state.abort = attempt;
    let handle: PlaybackHandle;
    try {
      handle = await this.deps.start(next, { signal: attempt.signal });
    } catch (error) {
      state.abort = null;
      if (state.generation !== generation) {
        this.idleIfStopped(key, state);
        return;
      }
      state.current = null;
      if (attempt.signal.aborted || state.halt) {
        if (state.halt) this.armIdle(key, state);
        else return this.pump(key, generation);
        return;
      }
      state.failures += 1;
      this.deps.onError(next, error);
      if (state.failures >= MAX_CONSECUTIVE_FAILURES) {
        state.paused = true;
        state.failures = 0;
        this.deps.onError(
          next,
          new Error("Paused after several tracks failed. Send resume or skip to continue."),
        );
        return;
      }
      return this.pump(key, generation);
    }

    if (state.generation !== generation || state.halt || attempt.signal.aborted) {
      handle.stop();
      await handle.cleanup().catch(() => undefined);
      if (state.generation !== generation) this.idleIfStopped(key, state);
      else if (state.halt) this.armIdle(key, state);
      else return this.pump(key, generation);
      return;
    }

    state.failures = 0;
    state.handle = handle;
    if (state.paused) handle.pause();
    if (next.announce) this.deps.onStart(next);

    let outcome: "finished" | "stopped" = "finished";
    try {
      outcome = await handle.done;
    } catch (error) {
      this.deps.onError(next, error);
      outcome = "finished";
    } finally {
      await handle.cleanup().catch(() => undefined);
      if (state.handle === handle) state.handle = null;
      if (state.abort === attempt) state.abort = null;
    }

    if (state.generation !== generation) {
      this.idleIfStopped(key, state);
      return;
    }
    state.current = null;
    if (state.halt) {
      this.armIdle(key, state);
      return;
    }
    if (state.paused) return;
    return this.pump(key, generation);
  }

  /** After stop() bumps the generation, the in-flight pump is the one that starts the idle timer. */
  private idleIfStopped(key: string, state: ChannelState): void {
    if (this.channels.get(key) !== state) return;
    if (state.halt && !state.current && state.upcoming.length === 0) this.armIdle(key, state);
  }

  /** Stop this channel without dropping its remaining tracks, and do not disconnect. */
  private suspend(key: string): void {
    const state = this.channels.get(key);
    if (!state) return;
    if (state.current) {
      state.upcoming.unshift(state.current);
      state.current = null;
    }
    state.generation += 1;
    state.pumping = false;
    this.interrupt(state);
    if (this.activeKey === key) this.activeKey = null;
  }

  private clearIdle(state: ChannelState): void {
    state.idle?.cancel();
    state.idle = null;
  }

  private armIdle(key: string, state: ChannelState): void {
    this.clearIdle(state);
    state.idle = this.deps.schedule(this.deps.idleMs, () => {
      void this.fireIdle(key);
    });
  }

  private async fireIdle(key: string): Promise<void> {
    const state = this.channels.get(key);
    if (!state) return;
    if (state.current || state.upcoming.length > 0 || state.pumping) return;
    const presence = state.presence;
    this.channels.delete(key);
    if (this.activeKey === key) {
      this.activeKey = null;
      try {
        await this.deps.leave();
      } catch (error) {
        console.error("[player] leave failed", error);
      }
      this.deps.onLeave(presence);
    }
  }
}
