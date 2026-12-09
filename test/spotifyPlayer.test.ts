import { describe, expect, it } from "vitest";
import { NOT_RUNNING, SpotifyPlayer, parseRepeat, type SpotifyRequest } from "../src/playback/spotifyPlayer.js";
import { INITIAL_SOLOIST_STATE, type SoloistCommand, type SoloistEvent, type SoloistState } from "../src/soloist/protocol.js";
import type { VoicePresence } from "../src/types.js";

const here: VoicePresence = { guildId: "g1", guildName: "Guild", channelId: "c1", channelName: "Music" };
const other: VoicePresence = { guildId: "g1", guildName: "Guild", channelId: "c2", channelName: "Other" };
const song = { uri: "spotify:track:now", entityType: "track", name: "Now", creators: ["Artist"], durationMs: 1000 };

function harness(initial: Partial<SoloistState> = {}, options: { connected?: boolean; autoJoin?: VoicePresence | null; idleMs?: number } = {}) {
  const sent: SoloistCommand[] = [];
  const joins: Array<{ presence: VoicePresence; fresh: boolean }> = [];
  const audio: boolean[] = [];
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  let leaves = 0;
  let restarts = 0;
  const soloist = {
    state: { ...INITIAL_SOLOIST_STATE, loggedIn: true, deviceName: "Bot", ...initial } as SoloistState,
    isConnected: () => options.connected ?? true,
    send: async (command: SoloistCommand): Promise<SoloistEvent> => {
      sent.push(command);
      if (command.command === "get_queue") {
        return { type: "queue_changed", upcoming: [{ uid: "a", source: "queue", item: { ...song, name: "Next", uri: "spotify:track:n" } }] } as SoloistEvent;
      }
      return { type: "command_result", command: command.command } as SoloistEvent;
    },
  };
  const player = new SpotifyPlayer({
    idleMs: options.idleMs ?? 60_000,
    soloist,
    deviceName: "Bot",
    join: async (presence, { fresh }) => {
      joins.push({ presence, fresh });
    },
    leave: async () => {
      leaves += 1;
    },
    setAudio: (on) => audio.push(on),
    restartAudio: () => {
      restarts += 1;
    },
    schedule: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    autoJoinTarget: () => options.autoJoin ?? null,
  });
  const set = (patch: Partial<SoloistState>) => {
    soloist.state = { ...soloist.state, ...patch };
    player.onSoloistState();
  };
  return { player, sent, joins, audio, timers, set, soloist, counts: () => ({ leaves, restarts }) };
}

const trackRequest: SpotifyRequest = { label: "Artist — Song", startUri: "spotify:track:s", followUris: [], queueUris: ["spotify:track:s"] };

describe("SpotifyPlayer requests", () => {
  it("explains what is wrong before Soloist is running or paired", async () => {
    expect(await harness({}, { connected: false }).player.request(here, trackRequest)).toBe(NOT_RUNNING);
    const unpaired = harness({ loggedIn: false });
    const reply = await unpaired.player.request(here, trackRequest);
    expect(reply).toMatch(/pick \*\*Bot\*\*/);
    expect(unpaired.sent).toEqual([]);
    expect(unpaired.joins).toEqual([]);
  });

  it("joins, takes over playback, and plays when nothing is playing", async () => {
    const h = harness({ isActive: false });
    const reply = await h.player.request(here, trackRequest);
    expect(h.joins).toEqual([{ presence: here, fresh: false }]);
    expect(h.sent).toEqual([{ command: "activate" }, { command: "play", uri: "spotify:track:s" }]);
    expect(reply).toBe("Playing Artist — Song in Guild / Music.");
  });

  it("queues behind the current song when Spotify is already playing here", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    await h.player.ensureJoined(here);
    const reply = await h.player.request(here, trackRequest);
    expect(h.sent).toEqual([{ command: "add_to_queue", uri: "spotify:track:s" }]);
    expect(reply).toBe("Queued Artist — Song in Guild / Music.");
  });

  it("plays an album context right away when its tracks couldn't be listed", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    await h.player.request(here, { label: "that album", startUri: "spotify:album:a", followUris: [], queueUris: [] });
    expect(h.sent).toEqual([{ command: "play", uri: "spotify:album:a" }]);
  });

  it("plays Liked Songs as the first song plus the rest queued", async () => {
    const h = harness({ isActive: true });
    const reply = await h.player.request(here, {
      label: "your Liked Songs",
      startUri: "spotify:track:1",
      followUris: ["spotify:track:2", "spotify:track:3"],
      queueUris: ["spotify:track:1", "spotify:track:2", "spotify:track:3"],
    });
    expect(h.sent).toEqual([
      { command: "play", uri: "spotify:track:1" },
      { command: "add_to_queue", uri: "spotify:track:2" },
      { command: "add_to_queue", uri: "spotify:track:3" },
    ]);
    expect(reply).toContain("Queued 2 more.");
  });
});

describe("SpotifyPlayer controls", () => {
  it("skips, goes back, pauses, and resumes through Soloist", async () => {
    const h = harness({ isActive: true, status: "playing", item: song, upcoming: [{ uid: "u", source: "queue", item: { ...song, name: "Next" } }] });
    expect(await h.player.skip()).toBe("Skipped. Next up: Artist — Next.");
    expect(await h.player.previous()).toBe("Went back.");
    expect(await h.player.pause()).toBe("Paused.");
    h.set({ status: "paused" });
    expect(await h.player.pause()).toBe("Already paused.");
    expect(await h.player.resume()).toBe("Resumed.");
    expect(h.sent.map((c) => c.command)).toEqual(["skip_next", "skip_prev", "pause", "play"]);
  });

  it("says nothing is playing instead of sending commands", async () => {
    const h = harness({ isActive: false });
    expect(await h.player.skip()).toBe("Nothing is playing.");
    expect(await h.player.pause()).toBe("Nothing is playing.");
    expect(h.sent).toEqual([]);
  });

  it("stop pauses and explains that Spotify keeps its queue", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    expect(await h.player.stop()).toMatch(/Spotify keeps its own queue/);
    expect(h.sent).toEqual([{ command: "pause" }]);
  });

  it("leave pauses Spotify and leaves voice", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    expect(await h.player.leave()).toBe("I'm not in a voice channel.");
    await h.player.ensureJoined(here);
    expect(await h.player.leave()).toBe("Left the voice channel and paused Spotify.");
    expect(h.sent).toEqual([{ command: "pause" }]);
    expect(h.counts().leaves).toBe(1);
    expect(h.player.currentPresence()).toBeNull();
  });

  it("lists the Spotify queue", async () => {
    const h = harness({ isActive: true, status: "paused", item: song });
    await h.player.ensureJoined(here);
    expect(await h.player.queue()).toBe("Spotify queue for Guild / Music (paused):\nNow playing: Artist — Now\n1. Artist — Next");
    expect(h.sent).toEqual([{ command: "get_queue", limit: 20 }]);
  });

  it("toggles shuffle and repeat", async () => {
    const h = harness({ shuffle: false, repeat: "off" });
    expect(await h.player.shuffle(undefined)).toBe("Shuffle is on.");
    expect(await h.player.shuffle("off")).toBe("Shuffle is off.");
    expect(await h.player.repeat("song")).toBe("Repeating this song.");
    expect(h.sent).toEqual([
      { command: "set_shuffle", enabled: true },
      { command: "set_shuffle", enabled: false },
      { command: "set_repeat_context", enabled: false },
      { command: "set_repeat_track", enabled: true },
    ]);
  });

  it("cycles repeat like the Spotify button", () => {
    expect(parseRepeat(undefined, "off")).toBe("context");
    expect(parseRepeat(undefined, "context")).toBe("track");
    expect(parseRepeat(undefined, "track")).toBe("off");
    expect(parseRepeat("all", "track")).toBe("context");
    expect(parseRepeat("none", "context")).toBe("off");
  });

  it("reports status", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    await h.player.ensureJoined(here);
    expect(h.player.status()).toBe("Spotify device: **Bot**\nSpotify is using this device.\nPlaying: Artist — Now\nVoice: Guild / Music");
  });
});

describe("SpotifyPlayer voice", () => {
  it("joins the followed user's channel when Spotify starts playing on the device", async () => {
    const h = harness({ isActive: false }, { autoJoin: here });
    h.set({ isActive: true, status: "playing", item: song });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.joins).toEqual([{ presence: here, fresh: false }]);
    expect(h.audio.at(-1)).toBe(true);
  });

  it("does not join anywhere without a target", async () => {
    const h = harness({ isActive: false }, { autoJoin: null });
    h.set({ isActive: true, status: "playing", item: song });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.joins).toEqual([]);
    expect(h.audio.at(-1)).toBe(false);
  });

  it("turns audio off when paused and leaves after the idle time", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    await h.player.ensureJoined(here);
    expect(h.audio.at(-1)).toBe(true);
    h.set({ status: "paused" });
    expect(h.audio.at(-1)).toBe(false);
    expect(h.timers).toHaveLength(1);
    h.set({ status: "playing" });
    expect(h.timers[0]!.cancelled).toBe(true);
    h.set({ status: "paused" });
    h.timers[1]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.counts().leaves).toBe(1);
    expect(h.player.currentPresence()).toBeNull();
  });

  it("rejoin does a fresh join and restarts audio", async () => {
    const h = harness({ isActive: true, status: "playing", item: song });
    await h.player.ensureJoined(here);
    expect(await h.player.rejoin(other)).toBe("resumed");
    expect(h.joins.at(-1)).toEqual({ presence: other, fresh: true });
    expect(h.counts().restarts).toBe(2);
    expect(h.player.currentChannelKey()).toBe("g1:c2");
  });
});
