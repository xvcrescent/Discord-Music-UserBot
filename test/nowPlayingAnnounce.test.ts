import { describe, expect, it } from "vitest";
import { NowPlayingAnnouncer, formatNowPlaying, type NowPlayingRecipient } from "../src/playback/nowPlayingAnnounce.js";
import { INITIAL_SOLOIST_STATE, type SoloistState } from "../src/soloist/protocol.js";

function song(name: string, artist = "Artist") {
  return { uri: `spotify:track:${name}`, entityType: "track", name, creators: [artist], durationMs: 1000 };
}

function state(patch: Partial<SoloistState>): SoloistState {
  return { ...INITIAL_SOLOIST_STATE, loggedIn: true, isActive: true, deviceName: "Bot", ...patch };
}

class Clock {
  t = 0;
  timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const timer = { at: this.t + ms, fn, cancelled: false };
    this.timers.push(timer);
    return { cancel: () => (timer.cancelled = true) };
  };
  advance(ms: number) {
    this.t += ms;
    for (const timer of this.timers) {
      if (!timer.cancelled && timer.at <= this.t) {
        timer.cancelled = true;
        timer.fn();
      }
    }
  }
}

function harness(options: { inVoice?: boolean; ready?: boolean; recipient?: NowPlayingRecipient | null } = {}) {
  const clock = new Clock();
  const sent: Array<{ recipient: NowPlayingRecipient; text: string }> = [];
  const flags = {
    inVoice: options.inVoice ?? true,
    ready: options.ready ?? true,
    recipient: options.recipient === undefined ? { userId: "u1", dmChannelId: "dm1" } : options.recipient,
  };
  const announcer = new NowPlayingAnnouncer({
    inVoice: () => flags.inVoice,
    discordReady: () => flags.ready,
    recipient: () => flags.recipient,
    send: async (recipient, text) => {
      sent.push({ recipient, text });
      return true;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    commandWindowMs: 8000,
    startupGraceMs: 60_000,
  });
  return { announcer, sent, flags, clock };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("now-playing DM", () => {
  it("uses the YouTube version's wording", () => {
    expect(formatNowPlaying(song("Creep", "Radiohead"))).toBe("Now playing Radiohead — Creep.");
    expect(formatNowPlaying({ name: "Episode", creators: [] })).toBe("Now playing Episode.");
  });

  it("announces songs picked in the Spotify app, once per song", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "idle", item: null }));
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A."]);
    expect(h.sent[0]!.recipient).toEqual({ userId: "u1", dmChannelId: "dm1" });
    // repeated events, pause, resume, seek
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    h.announcer.onState(state({ status: "paused", item: song("A") }));
    h.announcer.onState(state({ status: "playing", item: song("A"), positionMs: 30_000 }));
    h.announcer.onState(state({ status: "buffering", item: song("A") }));
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(h.sent).toHaveLength(1);
    h.announcer.onState(state({ status: "playing", item: song("B") }));
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A.", "Now playing Artist — B."]);
  });

  it("at startup announces the loaded song only if it is playing", async () => {
    const playing = harness();
    playing.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(playing.sent).toHaveLength(1);

    const paused = harness();
    paused.announcer.onState(state({ status: "paused", item: song("A") }));
    paused.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(paused.sent).toHaveLength(0);
    paused.announcer.onState(state({ status: "playing", item: song("B") }));
    await tick();
    expect(paused.sent.map((s) => s.text)).toEqual(["Now playing Artist — B."]);
  });

  it("does not take a bare auth event as the baseline", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "idle", item: null })); // auth_state on connect
    h.announcer.onState(state({ status: "paused", item: song("A") })); // get_state snapshot
    h.announcer.onState(state({ status: "playing", item: song("A") })); // resumed in the Spotify app
    await tick();
    expect(h.sent).toHaveLength(0);
  });

  it("announces the first song after an idle snapshot", async () => {
    const h = harness();
    h.announcer.notePlaybackSnapshot();
    h.announcer.onState(state({ status: "idle", item: null }));
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(h.sent).toHaveLength(1);
  });

  it("treats the first snapshot after a Soloist reconnect as the baseline", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    h.announcer.onSoloistDisconnected();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(h.sent).toHaveLength(1);
  });

  it("does not send when the bot is not in voice, but catches up if it joins soon", async () => {
    const h = harness({ inVoice: false });
    h.announcer.onState(state({ status: "idle" }));
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(h.sent).toHaveLength(0);
    h.flags.inVoice = true;
    h.announcer.onVoiceJoined();
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A."]);
  });

  it("drops a held message when the bot never gets into voice", async () => {
    const h = harness({ inVoice: false });
    h.announcer.onState(state({ status: "idle" }));
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    h.clock.advance(61_000);
    h.flags.inVoice = true;
    h.announcer.onVoiceJoined();
    await tick();
    expect(h.sent).toHaveLength(0);
  });

  it("does not send while Discord is not connected or nobody is known", async () => {
    const offline = harness({ ready: false });
    offline.announcer.onState(state({ status: "idle" }));
    offline.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(offline.sent).toHaveLength(0);

    const nobody = harness({ recipient: null });
    nobody.announcer.onState(state({ status: "idle" }));
    nobody.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    expect(nobody.sent).toHaveLength(0);
  });

  it("does not double-post when a DM request already replied Playing X (event before reply)", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "idle" }));
    const done = h.announcer.beginCommand();
    h.announcer.onState(state({ status: "playing", item: song("Song", "Band") }));
    await tick();
    expect(h.sent).toHaveLength(0);
    done(["Playing Band — Song in Guild / Music."]);
    await tick();
    expect(h.sent).toHaveLength(0);
  });

  it("does not double-post when the reply came first (event after reply)", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    h.sent.length = 0;
    const done = h.announcer.beginCommand();
    done(["Skipped. Next up: Artist — B."]);
    h.announcer.onState(state({ status: "playing", item: song("B") }));
    await tick();
    expect(h.sent).toHaveLength(0);
  });

  it("still announces after previous, whose reply doesn't name the song", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "playing", item: song("B") }));
    await tick();
    h.sent.length = 0;
    const done = h.announcer.beginCommand();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    done(["Went back."]);
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A."]);
  });

  it("announces a song a command started if Soloist reports it after the command window", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "idle" }));
    const done = h.announcer.beginCommand();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    h.clock.advance(9000);
    done([]);
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A."]);
  });

  it("announces a queued song later even if an earlier reply mentioned it", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "playing", item: song("A") }));
    await tick();
    const done = h.announcer.beginCommand();
    done(["Queued Artist — B in Guild / Music."]);
    h.clock.advance(20_000);
    h.announcer.onState(state({ status: "playing", item: song("B") }));
    await tick();
    expect(h.sent.map((s) => s.text)).toEqual(["Now playing Artist — A.", "Now playing Artist — B."]);
  });

  it("ignores playback on another Spotify device", async () => {
    const h = harness();
    h.announcer.onState(state({ status: "idle" }));
    h.announcer.onState(state({ status: "playing", item: song("A"), isActive: false }));
    await tick();
    expect(h.sent).toHaveLength(0);
  });
});
