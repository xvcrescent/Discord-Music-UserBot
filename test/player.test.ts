import { describe, expect, it } from "vitest";
import { Player, type PlaybackHandle } from "../src/playback/player.js";
import type { Track, VoicePresence } from "../src/types.js";

const studio: VoicePresence = {
  guildId: "g1",
  guildName: "Studio",
  channelId: "c1",
  channelName: "General",
};
const friends: VoicePresence = {
  guildId: "g2",
  guildName: "Friends",
  channelId: "c2",
  channelName: "Music",
};

function track(title: string, channelId = "dm"): Track {
  return {
    title,
    artist: "Radiohead",
    searchQuery: `Radiohead - ${title}`,
    directUrl: null,
    requestedBy: "111",
    replyChannelId: channelId,
    announce: true,
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function harness(idleMs = 1_000) {
  const joins: string[] = [];
  const leaves: number[] = [];
  const started: string[] = [];
  const errors: string[] = [];
  const timers: Array<{ fn: () => void; cancelled: boolean }> = [];
  const handles: Array<ReturnType<typeof deferred<"finished" | "stopped">>> = [];
  const transport: string[] = [];

  const player = new Player({
    idleMs,
    join: async (presence) => {
      joins.push(presence.channelId);
    },
    leave: async () => {
      leaves.push(1);
    },
    start: async (item) => {
      started.push(item.title);
      const gate = deferred<"finished" | "stopped">();
      handles.push(gate);
      const handle: PlaybackHandle = {
        done: gate.promise,
        pause: () => transport.push("pause"),
        resume: () => transport.push("resume"),
        stop: () => gate.resolve("stopped"),
        cleanup: async () => undefined,
      };
      return handle;
    },
    schedule: (_ms, fn) => {
      const timer = { fn, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    onStart: () => undefined,
    onError: (_item, error) => {
      errors.push(error instanceof Error ? error.message : String(error));
    },
    onLeave: () => undefined,
  });

  return { player, joins, leaves, started, errors, timers, handles, transport };
}

describe("per-channel queue", () => {
  it("plays the first request and queues the rest on that channel", async () => {
    const { player, started } = harness();
    const result = player.request(studio, [track("Creep"), track("Idioteque")]);
    expect(result.started?.title).toBe("Creep");
    expect(result.queued.map((item) => item.title)).toEqual(["Idioteque"]);
    await flush();
    expect(started).toEqual(["Creep"]);
    const view = player.view("g1:c1");
    expect(view?.current?.title).toBe("Creep");
    expect(view?.upcoming.map((item) => item.title)).toEqual(["Idioteque"]);
  });

  it("skips to the next track and stop clears the queue", async () => {
    const { player, handles, started } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    const skipped = player.skip("g1:c1");
    expect(skipped).toMatchObject({ status: "skipped", next: { title: "Idioteque" } });
    await flush();
    expect(started).toEqual(["Creep", "Idioteque"]);
    handles[0]?.resolve("stopped");
    await flush();
    player.stop("g1:c1");
    await flush();
    expect(player.view("g1:c1")?.upcoming).toEqual([]);
    expect(player.view("g1:c1")?.current).toBeNull();
  });

  it("leaves only the active channel after the queue has been empty", async () => {
    const { player, handles, leaves, timers } = harness();
    player.request(studio, [track("Creep")]);
    await flush();
    handles[0]?.resolve("finished");
    await flush();
    expect(leaves).toHaveLength(0);
    expect(timers.some((timer) => !timer.cancelled)).toBe(true);
    for (const timer of timers) {
      if (!timer.cancelled) timer.fn();
    }
    await flush();
    expect(leaves).toHaveLength(1);
    expect(player.sessions()).toEqual([]);
  });

  it("keeps a separate queue per voice channel and moves playback instead of mixing them", async () => {
    const { player, joins, started, handles } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    player.request(friends, [track("Lotus Flower")]);
    await flush();
    expect(joins).toEqual(["c1", "c2"]);
    expect(started).toEqual(["Creep", "Lotus Flower"]);
    const studioQueue = player.view("g1:c1");
    expect(studioQueue?.current).toBeNull();
    expect(studioQueue?.upcoming.map((item) => item.title)).toEqual(["Creep", "Idioteque"]);
    expect(player.view("g2:c2")?.current?.title).toBe("Lotus Flower");
    handles[1]?.resolve("finished");
    await flush();
    expect(player.view("g1:c1")?.upcoming.map((item) => item.title)).toEqual(["Creep", "Idioteque"]);
  });

  it("pauses and resumes the active track", async () => {
    const { player, transport } = harness();
    player.request(studio, [track("Creep")]);
    await flush();
    expect(player.view("g1:c1")?.current?.title).toBe("Creep");
    expect(player.pause("g1:c1")).toBe("paused");
    expect(player.pause("g1:c1")).toBe("already");
    expect(player.resume("g1:c1")).toBe("resumed");
    expect(player.resume("g1:c1")).toBe("already");
    expect(transport).toEqual(["pause", "resume"]);
  });

  it("removes upcoming songs by the numbers shown in the queue", async () => {
    const { player, started } = harness();
    player.request(studio, [track("Creep"), track("Idioteque"), track("Karma Police")]);
    await flush();
    const result = player.removePositions("g1:c1", [3, 2]);
    expect(result.removed.map((item) => item.track.title)).toEqual(["Idioteque", "Karma Police"]);
    expect(player.view("g1:c1")?.current?.title).toBe("Creep");
    expect(player.view("g1:c1")?.upcoming).toEqual([]);
    expect(started).toEqual(["Creep"]);
  });

  it("removing the now-playing number skips to the next song", async () => {
    const { player, started } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    const result = player.removePositions("g1:c1", [1]);
    expect(result.removed[0]?.track.title).toBe("Creep");
    await flush();
    expect(started).toEqual(["Creep", "Idioteque"]);
    expect(player.view("g1:c1")?.current?.title).toBe("Idioteque");
  });
});


describe("join and rejoin", () => {
  it("moves the current track and queue to another voice channel without clearing them", async () => {
    const { player, started } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    expect(started).toEqual(["Creep"]);
    player.transferTo(friends);
    expect(player.view("g1:c1")).toBeNull();
    expect(player.view("g2:c2")?.current?.title).toBe("Creep");
    expect(player.view("g2:c2")?.upcoming.map((item) => item.title)).toEqual(["Idioteque"]);
  });

  it("leaves voice without clearing the current track or queue", async () => {
    const { player, leaves } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    await player.leaveVoiceKeepQueue();
    expect(leaves).toHaveLength(1);
    expect(player.currentChannelKey()).toBeNull();
    expect(player.view("g1:c1")?.current?.title).toBe("Creep");
    expect(player.view("g1:c1")?.upcoming.map((item) => item.title)).toEqual(["Idioteque"]);
  });

  it("replays the current track from a seek and keeps the rest of the queue", async () => {
    const { player, started } = harness();
    player.request(studio, [track("Creep"), track("Idioteque")]);
    await flush();
    const view = player.view("g1:c1");
    player.replay(studio, view!.current!, view!.upcoming, 12);
    await flush();
    expect(started).toEqual(["Creep", "Creep"]);
    expect(player.view("g1:c1")?.current?.seekSeconds).toBe(12);
    expect(player.view("g1:c1")?.upcoming.map((item) => item.title)).toEqual(["Idioteque"]);
  });

  it("joins an empty channel and does not leave until the normal idle timer fires", async () => {
    const { player, joins, leaves, timers } = harness(1_000);
    await player.joinIdle(studio);
    await flush();
    expect(joins).toEqual(["c1"]);
    expect(leaves).toHaveLength(0);
    expect(player.currentChannelKey()).toBe("g1:c1");
    expect(player.view("g1:c1")?.current).toBeNull();
    expect(player.view("g1:c1")?.upcoming).toEqual([]);
    expect(timers.some((timer) => !timer.cancelled)).toBe(true);
    for (const timer of timers) {
      if (!timer.cancelled) timer.fn();
    }
    await flush();
    expect(leaves).toHaveLength(1);
    expect(player.sessions()).toEqual([]);
  });
});
