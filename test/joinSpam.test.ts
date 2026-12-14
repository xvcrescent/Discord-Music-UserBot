import { describe, expect, it } from "vitest";
import { parseDmCommand } from "../src/decision/commands.js";
import { decideIncoming } from "../src/decision/incoming.js";
import { COMMAND_CATEGORIES, formatHelpText } from "../src/decision/commandCatalog.js";
import { isSideChatCommand } from "../src/decision/sideChat.js";
import { handleDm } from "../src/handleDm.js";
import {
  JOIN_SPAM_DEBOUNCE_MS,
  JOIN_SPAM_MAX_ATTEMPTS,
  JOIN_SPAM_MAX_MS,
  JOIN_SPAM_STABLE_MS,
  JoinSpam,
  joinFailureDelayMs,
} from "../src/playback/joinSpam.js";
import type { AppConfig } from "../src/config.js";
import type { VoicePresence } from "../src/types.js";

const studio: VoicePresence = { guildId: "g1", guildName: "Studio", channelId: "c1", channelName: "General" };
const lounge: VoicePresence = { guildId: "g1", guildName: "Studio", channelId: "c2", channelName: "Lounge" };
const friends: VoicePresence = { guildId: "g2", guildName: "Friends", channelId: "c9", channelName: "Music" };

describe("join spam command parsing", () => {
  it.each(["join spam", "Join Spam", "!join spam", "joinspam", "spam join", "rejoin spam", "join  spam"])(
    "reads %s as start",
    (text) => {
      expect(parseDmCommand(text)).toEqual({ kind: "join-spam", action: "start" });
    },
  );

  it.each(["join spam stop", "join spam off", "join spam cancel", "stop join spam", "cancel join spam", "stop spam"])(
    "reads %s as stop",
    (text) => {
      expect(parseDmCommand(text)).toEqual({ kind: "join-spam", action: "stop" });
    },
  );

  it("leaves plain join and song requests alone", () => {
    expect(parseDmCommand("join")).toEqual({ kind: "join" });
    expect(parseDmCommand("rejoin")).toEqual({ kind: "join" });
    expect(parseDmCommand("join spam please")).toMatchObject({ kind: "request" });
    expect(parseDmCommand("play join spam")).toMatchObject({ kind: "request", explicitPlay: true });
  });

  it("works from a voice channel's side chat", () => {
    expect(isSideChatCommand("join spam")).toBe(true);
  });
});

describe("join spam decisions", () => {
  const base = {
    authorId: "1",
    ownerId: "1",
    allowedUserIds: [],
    unauthorized: "ignore" as const,
    presences: [studio],
    sessions: [],
    pending: null,
    now: 1_000,
    pendingTtlMs: 60_000,
  };

  it("starts join spam in the one shared voice channel", () => {
    expect(decideIncoming({ ...base, text: "join spam" })).toMatchObject({ type: "join", presence: studio, spam: true });
  });

  it("does not mark a plain join as spam", () => {
    const decision = decideIncoming({ ...base, text: "join" });
    expect(decision).toMatchObject({ type: "join", presence: studio });
    expect(decision).not.toHaveProperty("spam");
  });

  it("asks which server, then remembers it was join spam", () => {
    const asked = decideIncoming({ ...base, presences: [studio, friends], text: "join spam" });
    expect(asked.type).toBe("ask");
    if (asked.type !== "ask") return;
    expect(asked.nextPending.spam).toBe(true);
    const chosen = decideIncoming({ ...base, presences: [studio, friends], pending: asked.nextPending, text: "2" });
    expect(chosen).toMatchObject({ type: "join", presence: friends, spam: true });
  });

  it("tells someone who is not in voice, and stops with a stop decision", () => {
    expect(decideIncoming({ ...base, presences: [], text: "join spam" })).toMatchObject({ type: "join", presence: null, spam: true });
    expect(decideIncoming({ ...base, text: "join spam stop" })).toMatchObject({ type: "join-spam-stop" });
  });

  it("ignores strangers", () => {
    expect(decideIncoming({ ...base, authorId: "9", text: "join spam" }).type).toBe("ignore");
  });

  it("uses the side chat's channel when forced", () => {
    expect(decideIncoming({ ...base, presences: [], forcedPresence: lounge, text: "join spam" })).toMatchObject({
      type: "join",
      presence: lounge,
      spam: true,
    });
  });
});

describe("join spam help", () => {
  it("is listed under Voice, one command per line", () => {
    const voice = COMMAND_CATEGORIES.find((category) => category.name === "Voice");
    const usages = voice?.commands.map((command) => command.usage) ?? [];
    expect(usages).toContain("join spam");
    expect(usages).toContain("join spam stop");
    const lines = formatHelpText().split("\n");
    expect(lines.filter((line) => line.includes("`join spam`"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("join spam stop"))).toHaveLength(1);
  });
});

class Clock {
  now = 0;
  private timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  schedule = (ms: number, fn: () => void) => {
    const timer = { at: this.now + ms, fn, cancelled: false };
    this.timers.push(timer);
    return { cancel: () => { timer.cancelled = true; } };
  };
  /** Advance time, firing due timers in order, letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers.filter((t) => !t.cancelled && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.now = due.at;
      due.cancelled = true;
      due.fn();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = end;
  }
}

function setup(options: { joinImpl?: (presence: VoicePresence, fresh: boolean) => Promise<void> } = {}) {
  const clock = new Clock();
  const state = { user: studio as VoicePresence | null, bot: null as string | null };
  const joins: Array<{ channelId: string; fresh: boolean }> = [];
  const said: string[] = [];
  const logs: string[] = [];
  const spam = new JoinSpam({
    now: () => clock.now,
    schedule: clock.schedule,
    userPresence: () => state.user,
    botChannelId: () => state.bot,
    join: async (presence, fresh) => {
      joins.push({ channelId: presence.channelId, fresh });
      if (options.joinImpl) await options.joinImpl(presence, fresh);
      else state.bot = presence.channelId;
      spam.notify();
    },
    log: (line) => logs.push(line),
  });
  return { clock, state, joins, said, logs, spam, begin: () => spam.begin("1", studio, (text) => said.push(text)) };
}

describe("JoinSpam", () => {
  it("joins right away, then is done after 5 seconds in the channel", async () => {
    const t = setup();
    t.begin();
    await t.clock.advance(0);
    expect(t.joins).toEqual([{ channelId: "c1", fresh: true }]);
    await t.clock.advance(JOIN_SPAM_STABLE_MS - 100);
    expect(t.spam.active()).toBe(true);
    expect(t.said).toEqual([]);
    await t.clock.advance(200);
    expect(t.spam.active()).toBe(false);
    expect(t.said).toHaveLength(1);
    expect(t.said[0]).toMatch(/staying/i);
  });

  it("rejoins quickly after being moved and restarts the 5 second clock", async () => {
    const t = setup();
    t.begin();
    await t.clock.advance(0);
    await t.clock.advance(3_000);
    t.state.bot = "c7"; // another bot moves us
    t.spam.notify();
    await t.clock.advance(JOIN_SPAM_DEBOUNCE_MS - 1);
    expect(t.joins).toHaveLength(1);
    await t.clock.advance(2);
    expect(t.joins).toHaveLength(2);
    expect(t.joins[1]).toEqual({ channelId: "c1", fresh: false });
    // the old 5s deadline (2s from now) must not end it
    await t.clock.advance(3_000);
    expect(t.spam.active()).toBe(true);
    await t.clock.advance(2_100);
    expect(t.spam.active()).toBe(false);
  });

  it("rejoins after a disconnect (no channel)", async () => {
    const t = setup();
    t.begin();
    await t.clock.advance(0);
    t.state.bot = null;
    t.spam.notify();
    await t.clock.advance(500);
    expect(t.joins).toHaveLength(2);
  });

  it("follows the user into a new channel", async () => {
    const t = setup();
    t.begin();
    await t.clock.advance(0);
    await t.clock.advance(2_000);
    t.state.user = lounge;
    t.spam.notify();
    await t.clock.advance(500);
    expect(t.joins.at(-1)).toEqual({ channelId: "c2", fresh: false });
    await t.clock.advance(5_200);
    expect(t.spam.active()).toBe(false);
    expect(t.said[0]).toMatch(/Lounge/);
  });

  it("stops when the user leaves voice", async () => {
    const t = setup();
    t.begin();
    await t.clock.advance(0);
    t.state.user = null;
    t.spam.notify();
    expect(t.spam.active()).toBe(false);
    expect(t.said[0]).toMatch(/left voice/i);
  });

  it("can be cancelled and then does nothing", async () => {
    const t = setup({ joinImpl: async () => undefined }); // never actually gets in
    t.begin();
    await t.clock.advance(0);
    expect(t.spam.stop()).toBe(true);
    const count = t.joins.length;
    await t.clock.advance(10_000);
    expect(t.joins).toHaveLength(count);
    expect(t.spam.stop()).toBe(false);
    expect(t.said).toEqual([]);
  });

  it("gives up after 60 attempts when another bot keeps winning", async () => {
    const t = setup({ joinImpl: async () => undefined });
    t.begin();
    await t.clock.advance(JOIN_SPAM_MAX_MS - 1_000);
    expect(t.joins.length).toBeLessThanOrEqual(JOIN_SPAM_MAX_ATTEMPTS);
    expect(t.spam.active()).toBe(false);
    expect(t.said[0]).toMatch(/60 tries|2 minutes/);
  });

  it("gives up at 2 minutes at the latest", async () => {
    const t = setup({ joinImpl: async () => { throw new Error("429 rate limited retry_after 20"); } });
    t.begin();
    await t.clock.advance(JOIN_SPAM_MAX_MS + 1_000);
    expect(t.spam.active()).toBe(false);
    expect(t.said[0]).toMatch(/2 minutes|60 tries/);
  });

  it("survives join errors and waits out a rate limit", async () => {
    let calls = 0;
    const t = setup({
      joinImpl: async (presence) => {
        calls += 1;
        if (calls === 1) throw new Error("You are being rate limited. retry_after: 3");
        t.state.bot = presence.channelId;
      },
    });
    t.begin();
    await t.clock.advance(0);
    expect(calls).toBe(1);
    await t.clock.advance(2_000);
    expect(calls).toBe(1); // still waiting out the 3 s retry_after
    await t.clock.advance(2_000);
    expect(calls).toBe(2);
    await t.clock.advance(5_200);
    expect(t.spam.active()).toBe(false);
    expect(t.said[0]).toMatch(/staying/i);
  });

  it("does not stack a second attempt while one is in flight", async () => {
    let release: () => void = () => undefined;
    const t = setup({ joinImpl: () => new Promise<void>((resolve) => { release = resolve; }) });
    t.begin();
    await t.clock.advance(0);
    t.spam.notify();
    t.spam.notify();
    await t.clock.advance(2_000);
    expect(t.joins).toHaveLength(1);
    release();
  });

  it("a new begin replaces the running one", async () => {
    const t = setup({ joinImpl: async () => undefined });
    t.begin();
    await t.clock.advance(0);
    t.begin();
    await t.clock.advance(0);
    expect(t.joins.filter((join) => join.fresh)).toHaveLength(2);
    expect(t.spam.active()).toBe(true);
  });
});

describe("join failure delays", () => {
  it("honors retry_after, backs off on 429s and on other errors", () => {
    expect(joinFailureDelayMs(new Error('{"retry_after": 1.5}'), 1)).toBe(1_750);
    expect(joinFailureDelayMs(new Error("HTTP 429"), 2)).toBe(4_000);
    expect(joinFailureDelayMs(new Error("boom"), 1)).toBe(500);
    expect(joinFailureDelayMs(new Error("boom"), 10)).toBe(4_000);
    expect(joinFailureDelayMs(new Error("retry_after 999"), 1)).toBe(15_000);
  });
});

describe("handleDm and join spam", () => {
  const config = { allowedUserIds: [], unauthorized: "ignore", pendingTtlMs: 60_000 } as unknown as AppConfig;

  function run(text: string, extra: { here?: VoicePresence | null; presences?: VoicePresence[] } = {}) {
    const calls: string[] = [];
    const joinSpam = {
      start: (_user: string, presence: VoicePresence) => { calls.push("start:" + presence.channelId); },
      stop: () => { calls.push("stop"); return true; },
    };
    const here = extra.here === undefined ? studio : extra.here;
    const player = {
      currentChannelKey: () => (here ? here.guildId + ":" + here.channelId : null),
      rejoin: async () => { calls.push("rejoin"); return "joined"; },
      leaveVoice: async () => { calls.push("leaveVoice"); return true; },
      leave: async () => { calls.push("leave"); return "Left."; },
      stop: async () => { calls.push("player.stop"); return "Stopped."; },
    };
    const result = handleDm({
      authorId: "1",
      channelId: "dm",
      text,
      ownerId: "1",
      config,
      presences: extra.presences ?? [studio],
      sessions: here ? [here] : [],
      pending: null,
      now: 1_000,
      spotify: null,
      player: player as never,
      equalizer: {} as never,
      joinSpam,
    });
    return { calls, result };
  }

  it("join spam starts the loop instead of a plain rejoin, with one short reply", async () => {
    const { calls, result } = run("join spam");
    const out = await result;
    expect(calls).toEqual(["start:c1"]);
    expect(out.replies).toHaveLength(1);
    expect(out.replies[0]).toMatch(/join spam on/i);
  });

  it("join spam stop cancels it", async () => {
    const { calls, result } = run("join spam stop");
    expect((await result).replies).toEqual(["Join spam stopped."]);
    expect(calls).toEqual(["stop"]);
  });

  it("a plain join takes over from join spam", async () => {
    const { calls, result } = run("join");
    await result;
    expect(calls).toEqual(["stop", "rejoin"]);
  });

  it("leave and stop cancel join spam too, even when the bot was moved out of voice", async () => {
    const leave = run("leave");
    const out = await leave.result;
    expect(leave.calls[0]).toBe("stop");
    expect(out.replies.at(-1)).toBe("Join spam stopped.");
    const moved = run("leave", { here: null });
    const movedOut = await moved.result;
    expect(moved.calls).toEqual(["stop"]);
    expect(movedOut.replies[0]).toMatch(/not (in|connected)/i);
    const stop = run("stop");
    await stop.result;
    expect(stop.calls[0]).toBe("stop");
  });

  it("does not let a stranger cancel it", async () => {
    const calls: string[] = [];
    const out = await handleDm({
      authorId: "9",
      channelId: "dm",
      text: "leave",
      ownerId: "1",
      config,
      presences: [],
      sessions: [],
      pending: null,
      now: 1,
      spotify: null,
      player: { currentChannelKey: () => null } as never,
      equalizer: {} as never,
      joinSpam: { start: () => undefined, stop: () => { calls.push("stop"); return true; } },
    });
    expect(out.replies).toEqual([]);
    expect(calls).toEqual([]);
  });
});
