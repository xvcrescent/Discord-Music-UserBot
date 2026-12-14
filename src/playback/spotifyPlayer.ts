import {
  audioShouldFlow,
  entityLabel,
  repeatCommands,
  type RepeatMode,
  type SoloistCommand,
  type SoloistEvent,
  type SoloistState,
} from "../soloist/protocol.js";
import { channelKey, placeLabel, type VoicePresence } from "../types.js";

/** What the bot needs from the Soloist connection. */
export interface SoloistControl {
  readonly state: SoloistState;
  isConnected(): boolean;
  send(command: SoloistCommand): Promise<SoloistEvent>;
}

export interface SpotifyPlayerDeps {
  idleMs: number;
  soloist: SoloistControl;
  deviceName: string;
  join(presence: VoicePresence, options: { fresh: boolean }): Promise<void>;
  leave(): Promise<void>;
  /** Turn the voice audio on or off (the capture → voice bridge). */
  setAudio(on: boolean): void;
  /** Re-open the voice audio after the connection changed. */
  restartAudio(): void;
  schedule(ms: number, fn: () => void): { cancel(): void };
  /** Where to go when Spotify starts playing on the bot while it is not in voice. */
  autoJoinTarget?(): VoicePresence | null;
  /** Called after the bot joined or rejoined a voice channel. */
  onJoined?(): void;
  onLeave?(presence: VoicePresence, reason: "idle" | "command"): void;
  log?(line: string): void;
}

/** One request from a DM, already resolved to Spotify URIs. */
export interface SpotifyRequest {
  /** What to call it in replies, for example "Artist — Song" or "album Blue". */
  label: string;
  /** Played right away when nothing is playing (a track, or an album/playlist context). */
  startUri: string;
  /** Tracks added to the queue after `startUri` starts (Liked Songs). */
  followUris: string[];
  /** Tracks added to the queue when something is already playing. Empty means "play now instead". */
  queueUris: string[];
  /** A short note added to the reply. */
  note?: string;
}

export const NOT_RUNNING =
  "Spotify Soloist isn't running yet. Check the bot window for a Soloist error, or run setup.bat again.";

export function pairingHelp(deviceName: string): string {
  return [
    `Spotify isn't connected yet. On a phone or computer on the same Wi-Fi as the bot's PC, open Spotify,`,
    `tap the devices button, and pick **${deviceName}**. You only need to do this once.`,
  ].join(" ");
}

export const REMOVE_UNSUPPORTED =
  "Spotify doesn't let other apps remove songs from its queue. Remove it from the queue in the Spotify app.";

const PLAYING_STATES = new Set(["playing", "paused", "buffering"]);

/**
 * The voice session plus the Spotify Connect device it plays. Spotify owns the queue;
 * this class joins and leaves voice, turns the audio on while Spotify plays, and turns
 * DM commands into Soloist commands.
 */
export class SpotifyPlayer {
  private presence: VoicePresence | null = null;
  private idle: { cancel(): void } | null = null;
  private joining: Promise<void> | null = null;

  constructor(private readonly deps: SpotifyPlayerDeps) {}

  sessions(): VoicePresence[] {
    return this.presence ? [this.presence] : [];
  }

  currentChannelKey(): string | null {
    return this.presence ? channelKey(this.presence) : null;
  }

  currentPresence(): VoicePresence | null {
    return this.presence;
  }

  /** True when Spotify is playing (or about to) on this bot. */
  playing(): boolean {
    return audioShouldFlow(this.deps.soloist.state);
  }

  /** Join `presence` unless already there. */
  async ensureJoined(presence: VoicePresence): Promise<void> {
    if (this.presence && channelKey(this.presence) === channelKey(presence)) return;
    await this.joinAt(presence, false);
  }

  /** Leave and join again (the `join` command). */
  async rejoin(presence: VoicePresence): Promise<"joined" | "resumed"> {
    const wasPlaying = this.playing();
    await this.joinAt(presence, true);
    return wasPlaying ? "resumed" : "joined";
  }

  /**
   * Move or reconnect to `presence` without the full leave-and-wait of rejoin(). Used by join
   * spam after another bot moves us. Playback keeps going: the audio restarts on the new link.
   */
  async reconnect(presence: VoicePresence): Promise<void> {
    await this.joinAt(presence, false);
  }

  /** Leave voice but keep Spotify as it is. */
  async leaveVoice(reason: "idle" | "command" = "command"): Promise<boolean> {
    const presence = this.presence;
    this.clearIdle();
    this.deps.setAudio(false);
    if (!presence) return false;
    this.presence = null;
    try {
      await this.deps.leave();
    } catch (error) {
      this.deps.log?.(`leave failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.deps.onLeave?.(presence, reason);
    return true;
  }

  /** Called on every Soloist state change. */
  onSoloistState(): void {
    const flow = this.playing();
    if (flow && !this.presence && !this.joining) {
      const target = this.deps.autoJoinTarget?.() ?? null;
      if (target) {
        this.deps.log?.(`Spotify started on ${this.deps.deviceName}; joining ${placeLabel(target)}`);
        void this.joinAt(target, false).catch((error) => {
          this.deps.log?.(`auto-join failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    this.deps.setAudio(flow && this.presence !== null);
    this.updateIdle(flow);
  }

  private async joinAt(presence: VoicePresence, fresh: boolean): Promise<void> {
    if (this.joining) await this.joining.catch(() => undefined);
    const run = (async () => {
      this.deps.setAudio(false);
      await this.deps.join(presence, { fresh });
      this.presence = presence;
      this.deps.onJoined?.();
      this.deps.restartAudio();
      this.deps.setAudio(this.playing());
      this.updateIdle(this.playing());
    })();
    this.joining = run;
    try {
      await run;
    } finally {
      if (this.joining === run) this.joining = null;
    }
  }

  private updateIdle(flow: boolean): void {
    if (flow || !this.presence) {
      this.clearIdle();
      return;
    }
    if (this.idle || this.deps.idleMs <= 0) return;
    this.idle = this.deps.schedule(this.deps.idleMs, () => {
      this.idle = null;
      if (this.playing() || !this.presence) return;
      const presence = this.presence;
      this.deps.log?.(`left ${placeLabel(presence)} after Spotify sat idle`);
      void this.leaveVoice("idle");
    });
  }

  private clearIdle(): void {
    this.idle?.cancel();
    this.idle = null;
  }

  /** A reason Spotify commands can't run right now, or null. */
  private notReady(): string | null {
    if (!this.deps.soloist.isConnected()) return NOT_RUNNING;
    if (!this.deps.soloist.state.loggedIn) return pairingHelp(this.deps.deviceName);
    return null;
  }

  private async takeOver(): Promise<void> {
    if (this.deps.soloist.state.isActive) return;
    await this.deps.soloist.send({ command: "activate" }).catch(() => undefined);
  }

  private busy(): boolean {
    const state = this.deps.soloist.state;
    return state.isActive && PLAYING_STATES.has(state.status) && state.item !== null;
  }

  async request(presence: VoicePresence, request: SpotifyRequest): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    await this.ensureJoined(presence);
    const where = placeLabel(presence);
    const note = request.note ? `${request.note}\n` : "";
    if (this.busy() && request.queueUris.length > 0) {
      let added = 0;
      for (const uri of request.queueUris) {
        try {
          await this.deps.soloist.send({ command: "add_to_queue", uri });
          added += 1;
        } catch (error) {
          if (added === 0) throw error;
          break;
        }
      }
      if (request.queueUris.length === 1) return `${note}Queued ${request.label} in ${where}.`;
      return `${note}Queued ${added} tracks from ${request.label} in ${where}.`;
    }
    await this.takeOver();
    await this.deps.soloist.send({ command: "play", uri: request.startUri });
    let queued = 0;
    for (const uri of request.followUris) {
      try {
        await this.deps.soloist.send({ command: "add_to_queue", uri });
        queued += 1;
      } catch {
        break;
      }
    }
    const more = queued > 0 ? ` Queued ${queued} more.` : "";
    return `${note}Playing ${request.label} in ${where}.${more}`;
  }

  async skip(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    if (!this.busy()) return "Nothing is playing.";
    const next = this.deps.soloist.state.upcoming[0]?.item;
    await this.deps.soloist.send({ command: "skip_next" });
    return next ? `Skipped. Next up: ${entityLabel(next)}.` : "Skipped.";
  }

  async previous(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    if (!this.busy()) return "Nothing is playing.";
    await this.deps.soloist.send({ command: "skip_prev" });
    return "Went back.";
  }

  async pause(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const state = this.deps.soloist.state;
    if (!state.isActive || state.status === "idle" || !state.item) return "Nothing is playing.";
    if (state.status === "paused") return "Already paused.";
    await this.deps.soloist.send({ command: "pause" });
    return "Paused.";
  }

  async resume(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const state = this.deps.soloist.state;
    if (state.isActive && state.status === "playing") return "Already playing.";
    if (this.presence === null) {
      const target = this.deps.autoJoinTarget?.() ?? null;
      if (target) await this.ensureJoined(target);
    }
    await this.takeOver();
    await this.deps.soloist.send({ command: "play" });
    return "Resumed.";
  }

  /** `stop` and `skip all`: Spotify keeps its own queue, so this pauses. */
  async stop(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const state = this.deps.soloist.state;
    if (state.isActive && state.status !== "paused" && state.status !== "idle") {
      await this.deps.soloist.send({ command: "pause" });
    }
    return "Stopped. Spotify keeps its own queue, so clear it in the Spotify app if you want it empty.";
  }

  async leave(): Promise<string> {
    if (!this.presence) return "I'm not in a voice channel.";
    const state = this.deps.soloist.state;
    if (this.deps.soloist.isConnected() && state.isActive && state.status === "playing") {
      await this.deps.soloist.send({ command: "pause" }).catch(() => undefined);
    }
    await this.leaveVoice("command");
    return "Left the voice channel and paused Spotify.";
  }

  async queue(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const event = await this.deps.soloist.send({ command: "get_queue", limit: 20 });
    const state = this.deps.soloist.state;
    const upcoming = event.type === "queue_changed" ? event.upcoming : state.upcoming;
    const where = this.presence ? ` for ${placeLabel(this.presence)}` : "";
    if (!state.item && upcoming.length === 0) return "Nothing is queued.";
    const lines = [`Spotify queue${where}${state.status === "paused" ? " (paused)" : ""}:`];
    if (state.item) lines.push(`Now playing: ${entityLabel(state.item)}`);
    upcoming.slice(0, 20).forEach((entry, index) => {
      lines.push(`${index + 1}. ${entityLabel(entry.item)}`);
    });
    if (upcoming.length > 20) lines.push(`…and ${upcoming.length - 20} more`);
    return lines.join("\n");
  }

  async nowPlaying(): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const state = this.deps.soloist.state;
    if (!state.isActive || !state.item) return `Nothing is playing on ${this.deps.deviceName}.`;
    const status = state.status === "paused" ? "Paused" : "Now playing";
    const context = state.context?.name ? ` (from ${state.context.name})` : "";
    return `${status}: ${entityLabel(state.item)}${context}.`;
  }

  async shuffle(argument: string | undefined): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const current = this.deps.soloist.state.shuffle;
    const word = (argument ?? "").toLowerCase();
    const enabled = word === "on" ? true : word === "off" ? false : !current;
    await this.deps.soloist.send({ command: "set_shuffle", enabled });
    return enabled ? "Shuffle is on." : "Shuffle is off.";
  }

  async repeat(argument: string | undefined): Promise<string> {
    const blocked = this.notReady();
    if (blocked) return blocked;
    const mode = parseRepeat(argument, this.deps.soloist.state.repeat);
    for (const command of repeatCommands(mode)) await this.deps.soloist.send(command);
    if (mode === "off") return "Repeat is off.";
    return mode === "track" ? "Repeating this song." : "Repeating the album or playlist.";
  }

  status(): string {
    const soloist = this.deps.soloist;
    if (!soloist.isConnected()) return NOT_RUNNING;
    const state = soloist.state;
    const lines = [`Spotify device: **${state.deviceName || this.deps.deviceName}**`];
    if (!state.loggedIn) {
      lines.push(pairingHelp(this.deps.deviceName));
    } else {
      lines.push(state.isActive ? "Spotify is using this device." : "Spotify is using another device. Pick this one in the Spotify app, or send play.");
      if (state.item) lines.push(`${state.status === "playing" ? "Playing" : "Current song"}: ${entityLabel(state.item)}`);
    }
    lines.push(this.presence ? `Voice: ${placeLabel(this.presence)}` : "Voice: not in a channel");
    return lines.join("\n");
  }
}

export function parseRepeat(argument: string | undefined, current: RepeatMode): RepeatMode {
  const word = (argument ?? "").trim().toLowerCase();
  if (word === "off" || word === "none") return "off";
  if (word === "track" || word === "song" || word === "one") return "track";
  if (word === "on" || word === "context" || word === "all" || word === "album" || word === "playlist") return "context";
  // No argument: off → all → song → off, like the Spotify app button.
  if (current === "off") return "context";
  if (current === "context") return "track";
  return "off";
}
