import { describe, expect, it } from "vitest";
import {
  INITIAL_SOLOIST_STATE,
  audioShouldFlow,
  currentPositionMs,
  encodeCommand,
  entityLabel,
  parseEvent,
  reduceState,
  repeatCommands,
} from "../src/soloist/protocol.js";

const trackEntity = {
  uri: "spotify:track:2JRo0gjbX4GrCqBYdRohoo",
  entity_type: "track",
  decorations: {
    identity: { name: "My Song" },
    visual_identity: { cover: [{ url: "https://i.scdn.co/image/x", size: "large" }] },
    parent: { entity: { uri: "spotify:album:4aawyAB9vmqN3uQ7FjRGTy", entity_type: "album", decorations: { identity: { name: "Album Name" } } } },
    creators: [
      { uri: "spotify:artist:1", decorations: { identity: { name: "Artist One" } } },
      { uri: "spotify:artist:2", decorations: { name: "Artist Two" } },
    ],
    playback: { duration_ms: 210000 },
  },
};

describe("Soloist protocol", () => {
  it("encodes commands as the documented JSON frames", () => {
    expect(JSON.parse(encodeCommand({ command: "play", uri: "spotify:playlist:abc" }))).toEqual({
      type: "command",
      command: "play",
      uri: "spotify:playlist:abc",
    });
    expect(JSON.parse(encodeCommand({ command: "get_queue", limit: 10 }))).toEqual({ type: "command", command: "get_queue", limit: 10 });
    expect(JSON.parse(encodeCommand({ command: "seek", position_ms: 30000 }))).toEqual({ type: "command", command: "seek", position_ms: 30000 });
  });

  it("orders repeat commands the way the API docs say", () => {
    expect(repeatCommands("off")).toEqual([
      { command: "set_repeat_track", enabled: false },
      { command: "set_repeat_context", enabled: false },
    ]);
    expect(repeatCommands("context")).toEqual([
      { command: "set_repeat_track", enabled: false },
      { command: "set_repeat_context", enabled: true },
    ]);
    expect(repeatCommands("track")).toEqual([
      { command: "set_repeat_context", enabled: false },
      { command: "set_repeat_track", enabled: true },
    ]);
  });

  it("parses the auth_state frame Soloist sends on connect (captured from a real Soloist 2.0.0)", () => {
    expect(parseEvent('{"type":"auth_state","logged_in":false,"is_active":false,"device_name":"Box Test"}')).toEqual({
      type: "auth_state",
      loggedIn: false,
      isActive: false,
      deviceName: "Box Test",
    });
    expect(parseEvent('{"type":"error","message":"command requires authentication"}')).toEqual({
      type: "error",
      message: "command requires authentication",
    });
  });

  it("parses a full playback_state snapshot", () => {
    const event = parseEvent(
      JSON.stringify({
        type: "playback_state",
        status: "playing",
        item: trackEntity,
        context: { uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M", entity_type: "playlist", decorations: { identity: { name: "Today's Top Hits" } } },
        position: { position_ms: 45000, timestamp_ms: 1747654321000, speed: 1.0 },
        volume: 65,
        is_active: true,
        options: { shuffle: true, repeat: "context", playback_speed: 1.0, modes: {} },
        available_actions: { pause: {}, seek: {} },
      }),
    );
    expect(event.type).toBe("playback_state");
    if (event.type !== "playback_state") return;
    expect(event.item).toEqual({
      uri: "spotify:track:2JRo0gjbX4GrCqBYdRohoo",
      entityType: "track",
      name: "My Song",
      creators: ["Artist One", "Artist Two"],
      durationMs: 210000,
    });
    expect(event.context?.name).toBe("Today's Top Hits");
    expect(event.shuffle).toBe(true);
    expect(event.repeat).toBe("context");
    expect(event.volume).toBe(65);
    expect(event.positionMs).toBe(45000);
  });

  it("parses queue entries with the entity under item", () => {
    const event = parseEvent(
      JSON.stringify({
        type: "queue_changed",
        previous: [],
        upcoming: [
          { uid: "u1", source: "queue", item: trackEntity },
          { uid: "", source: "context", item: { uri: "spotify:track:b", entity_type: "track", decorations: { identity: { name: "B" } } } },
          { nonsense: true },
        ],
      }),
    );
    expect(event.type).toBe("queue_changed");
    if (event.type !== "queue_changed") return;
    expect(event.upcoming.map((entry) => [entry.uid, entry.source, entry.item.name])).toEqual([
      ["u1", "queue", "My Song"],
      ["spotify:track:b", "context", "B"],
    ]);
  });

  it("treats bad frames as unknown instead of throwing", () => {
    expect(parseEvent("{bad").type).toBe("unknown");
    expect(parseEvent("[]").type).toBe("unknown");
    expect(parseEvent('{"type":"something_new"}').type).toBe("unknown");
  });

  it("reduces granular events into state", () => {
    let state = reduceState(INITIAL_SOLOIST_STATE, parseEvent('{"type":"auth_state","logged_in":true,"is_active":false,"device_name":"Bot"}'));
    expect(state.loggedIn).toBe(true);
    state = reduceState(state, parseEvent('{"type":"device_changed","is_active":true,"device_name":"Bot"}'));
    state = reduceState(state, parseEvent(JSON.stringify({ type: "track_changed", item: trackEntity })));
    state = reduceState(state, parseEvent('{"type":"playback_changed","status":"playing"}'));
    state = reduceState(state, parseEvent('{"type":"volume_changed","volume":42}'));
    state = reduceState(state, parseEvent('{"type":"options_changed","options":{"shuffle":true}}'));
    expect(state).toMatchObject({ isActive: true, status: "playing", volume: 42, shuffle: true, repeat: "off" });
    expect(state.item?.name).toBe("My Song");
    expect(audioShouldFlow(state)).toBe(true);
    state = reduceState(state, parseEvent('{"type":"playback_changed","status":"paused"}'));
    expect(audioShouldFlow(state)).toBe(false);
  });

  it("forgets playback when Soloist logs out", () => {
    let state = reduceState(INITIAL_SOLOIST_STATE, parseEvent('{"type":"auth_state","logged_in":true,"is_active":true,"device_name":"Bot"}'));
    state = reduceState(state, parseEvent('{"type":"playback_changed","status":"playing"}'));
    state = reduceState(state, parseEvent('{"type":"auth_state","logged_in":false,"is_active":false,"device_name":"Bot"}'));
    expect(state.status).toBe("idle");
    expect(audioShouldFlow(state)).toBe(false);
  });

  it("only sends audio while this device is active and playing", () => {
    expect(audioShouldFlow({ loggedIn: true, isActive: true, status: "buffering" })).toBe(true);
    expect(audioShouldFlow({ loggedIn: true, isActive: false, status: "playing" })).toBe(false);
    expect(audioShouldFlow({ loggedIn: false, isActive: true, status: "playing" })).toBe(false);
    expect(audioShouldFlow({ loggedIn: true, isActive: true, status: "idle" })).toBe(false);
  });

  it("interpolates the playback position", () => {
    expect(currentPositionMs({ positionMs: 1000, timestampMs: 10_000, speed: 1 }, 12_500)).toBe(3500);
    expect(currentPositionMs({ positionMs: 1000, timestampMs: 10_000, speed: 0 }, 12_500)).toBe(1000);
  });

  it("labels entities like the rest of the bot", () => {
    expect(entityLabel({ name: "Creep", creators: ["Radiohead"] })).toBe("Radiohead — Creep");
    expect(entityLabel({ name: "Podcast", creators: [] })).toBe("Podcast");
  });
});
