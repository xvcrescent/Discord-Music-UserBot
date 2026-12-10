import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiLogWriter,
  classifySocket,
  gatewayOpcodeName,
  localIso,
  redactApiText,
  sanitizeRoute,
  voiceOpcodeName,
} from "../src/logging/apiLog.js";
import { installGatewayHook, installRestHook } from "../src/logging/discordApiHooks.js";

const require = createRequire(import.meta.url);
const FAKE_DISCORD_TOKEN = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GhijkL", "abcdefghijklmnopqrstuvwxyz0123456789"].join(".");

function tempLog() {
  const dir = mkdtempSync(path.join(tmpdir(), "api-log-"));
  return { dir, file: path.join(dir, "API.log"), rotated: path.join(dir, "API.log.1") };
}

describe("API.log formatting", () => {
  it("writes ISO local timestamps with an offset", () => {
    expect(localIso(new Date(2026, 11, 9, 18, 56, 1, 7))).toMatch(/^2026-12-09T18:56:01\.007[+-]\d{2}:\d{2}$/);
  });

  it("strips credential query parameters and path tokens but keeps IDs", () => {
    expect(sanitizeRoute("/api/v10/channels/123/messages?limit=10")).toBe("/api/v10/channels/123/messages?limit=10");
    expect(sanitizeRoute("/api/v10/gateway?v=10&encoding=json&token=secret")).toBe("/api/v10/gateway?v=10&encoding=json&token=[redacted]");
    expect(sanitizeRoute("/api/v10/webhooks/111/abcDEF-token")).toBe("/api/v10/webhooks/111/[redacted]");
    expect(sanitizeRoute("/api/v10/invites/abcdef")).toBe("/api/v10/invites/[redacted]");
  });

  it("redacts tokens, keys, and configured secrets", () => {
    const text = `x ${FAKE_DISCORD_TOKEN} Authorization: Bot ${FAKE_DISCORD_TOKEN} spak_abcdefgh1234 custom-secret-value`;
    const out = redactApiText(text, ["custom-secret-value"]);
    expect(out).not.toContain(FAKE_DISCORD_TOKEN);
    expect(out).not.toContain("spak_abcdefgh1234");
    expect(out).not.toContain("custom-secret-value");
    expect(out).toContain("[redacted]");
  });

  it("names gateway and voice opcodes without reading payloads", () => {
    expect(gatewayOpcodeName(JSON.stringify({ op: 2, d: { token: FAKE_DISCORD_TOKEN } }))).toBe("IDENTIFY");
    expect(gatewayOpcodeName(JSON.stringify({ op: 4, d: { channel_id: "1" } }))).toBe("VOICE_STATE_UPDATE");
    expect(gatewayOpcodeName(JSON.stringify({ op: 6, d: { token: FAKE_DISCORD_TOKEN } }))).toBe("RESUME");
    expect(gatewayOpcodeName(JSON.stringify({ op: 1, d: 1 }))).toBe("HEARTBEAT");
    expect(voiceOpcodeName(JSON.stringify({ op: 0, d: { token: "voice-token" } }))).toBe("IDENTIFY");
    expect(voiceOpcodeName(JSON.stringify({ op: 3 }))).toBe("HEARTBEAT");
    expect(voiceOpcodeName(Buffer.from([26, 1, 2, 3]))).toBe("DAVE_MLS_KEY_PACKAGE");
  });

  it("classifies Discord sockets and ignores others", () => {
    expect(classifySocket("wss://gateway.discord.gg/?v=10")).toEqual({ type: "GATEWAY", host: "gateway.discord.gg" });
    expect(classifySocket("wss://gateway-us-east1-b.discord.gg/?v=10")).toEqual({ type: "GATEWAY", host: "gateway-us-east1-b.discord.gg" });
    expect(classifySocket("wss://us-east1234.discord.media/?v=8")).toEqual({ type: "VOICE-GW", host: "us-east1234.discord.media" });
    expect(classifySocket("ws://127.0.0.1:5000")).toBeNull();
    expect(classifySocket("wss://notdiscord.com.example.org")).toBeNull();
  });
});

describe("API.log writer", () => {
  it("logs one line per request with totals, per-minute count, and a 429 flag", async () => {
    const t = tempLog();
    const writer = new ApiLogWriter({ filePath: t.file, rotatedPath: t.rotated, flushMs: 5 });
    writer.startupMarkerSync(42);
    const at = new Date();
    writer.record({ type: "REST", method: "GET", target: "/api/v10/users/@me", status: 200, durationMs: 83.4, at });
    writer.record({ type: "GATEWAY", method: "VOICE_STATE_UPDATE", target: "gateway.discord.gg", status: null, durationMs: null, at });
    writer.record({ type: "REST", method: "POST", target: "/api/v10/channels/1/messages", status: 429, durationMs: 12, at });
    await writer.flush();
    const lines = readFileSync(t.file, "utf8").trim().split("\n");
    expect(lines[0]).toMatch(/ START --- bot started \(pid 42\)$/);
    expect(lines[1]).toMatch(/ REST {5}GET \/api\/v10\/users\/@me -> 200 83ms \| total=1 \(REST 1, GATEWAY 0, VOICE-GW 0\) last60s=1$/);
    expect(lines[2]).toContain("GATEWAY  VOICE_STATE_UPDATE gateway.discord.gg -> - -");
    expect(lines[3]).toMatch(/-> 429 12ms .* total=3 .* 429s=1 \*\*\* 429 RATE LIMITED \*\*\*$/);
  });

  it("appends across restarts", async () => {
    const t = tempLog();
    writeFileSync(t.file, "old line\n");
    const writer = new ApiLogWriter({ filePath: t.file });
    writer.startupMarkerSync(1);
    await writer.flush();
    const text = readFileSync(t.file, "utf8");
    expect(text.startsWith("old line\n")).toBe(true);
    expect(text).toContain("START --- bot started");
  });

  it("rotates to API.log.1 at the size cap", async () => {
    const t = tempLog();
    writeFileSync(t.file, "x".repeat(1000));
    const writer = new ApiLogWriter({ filePath: t.file, rotatedPath: t.rotated, maxBytes: 1100 });
    writer.record({ type: "REST", method: "GET", target: "/api/v10/gateway", status: 200, durationMs: 1 });
    await writer.flush();
    expect(readFileSync(t.rotated, "utf8")).toBe("x".repeat(1000));
    const current = readFileSync(t.file, "utf8");
    expect(current).toContain("GET /api/v10/gateway");
    expect(current.length).toBeLessThan(1000);
  });

  it("never writes tokens to the file", async () => {
    const t = tempLog();
    const writer = new ApiLogWriter({ filePath: t.file, secrets: [FAKE_DISCORD_TOKEN] });
    writer.record({ type: "REST", method: "GET", target: `/api/v10/users/@me?token=${FAKE_DISCORD_TOKEN}`, status: 401, durationMs: 1 });
    await writer.flush();
    expect(readFileSync(t.file, "utf8")).not.toContain(FAKE_DISCORD_TOKEN);
  });

  it("does not throw when the log path is not writable", async () => {
    // A file where a directory is needed. (Node's recursive mkdir hangs forever under /proc on Linux.)
    const t = tempLog();
    const blocker = path.join(t.dir, "blocker");
    writeFileSync(blocker, "x");
    const writer = new ApiLogWriter({ filePath: path.join(blocker, "dir", "API.log"), report: () => undefined });
    expect(() => writer.record({ type: "REST", method: "GET", target: "/", status: 200, durationMs: 1 })).not.toThrow();
    await expect(writer.flush()).resolves.toBeUndefined();
  });
});

describe("Discord hooks", () => {
  it("logs REST requests to Discord, with status and 429 flag, and skips other hosts", async () => {
    const t = tempLog();
    const writer = new ApiLogWriter({ filePath: t.file, flushMs: 5 });
    const server = http.createServer((req, res) => {
      res.statusCode = req.url?.includes("limited") ? 429 : 200;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const uninstall = installRestHook(writer, { extraHosts: ["127.0.0.1"] });
    await (await fetch(`http://127.0.0.1:${port}/api/v10/channels/123/messages`, { method: "POST", body: "secret message body" })).text();
    await (await fetch(`http://127.0.0.1:${port}/api/v10/limited`)).text();
    const uninstallAll = uninstall;
    uninstallAll();
    const uninstallNone = installRestHook(writer);
    await (await fetch(`http://127.0.0.1:${port}/spotify/not-discord`)).text();
    uninstallNone();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writer.flush();
    server.close();
    const text = readFileSync(t.file, "utf8");
    expect(text).toContain("REST     POST /api/v10/channels/123/messages -> 200");
    expect(text).toMatch(/GET \/api\/v10\/limited -> 429 .*\*\*\* 429 RATE LIMITED \*\*\*/);
    expect(text).not.toContain("spotify/not-discord");
    expect(text).not.toContain("secret message body");
  });

  it("logs gateway and voice gateway sends from the ws package, opcode only", async () => {
    const t = tempLog();
    const writer = new ApiLogWriter({ filePath: t.file, flushMs: 5 });
    const WS = require("ws") as { prototype: { send: (...args: unknown[]) => unknown } };
    const uninstall = installGatewayHook(writer);
    const sent: unknown[] = [];
    // Fake sockets: call the patched prototype with objects that look like ws instances.
    const make = (url: string) => {
      const socket = Object.create(WS.prototype) as object;
      Object.defineProperty(socket, "url", { value: url });
      return socket;
    };
    const fakeGateway = make("wss://gateway.discord.gg/?v=10&encoding=json");
    const fakeVoice = make("wss://canada1234.discord.media/?v=8");
    const fakeLocal = make("ws://127.0.0.1:1234");
    const proto = WS.prototype as { send: (...args: unknown[]) => unknown };
    const patched = proto.send;
    for (const [socket, data] of [
      [fakeGateway, JSON.stringify({ op: 2, d: { token: FAKE_DISCORD_TOKEN } })],
      [fakeGateway, JSON.stringify({ op: 4, d: { guild_id: "1", channel_id: "2" } })],
      [fakeVoice, JSON.stringify({ op: 0, d: { token: "voice-secret-token" } })],
      [fakeLocal, JSON.stringify({ op: 1 })],
    ] as const) {
      try {
        patched.call(socket, data);
      } catch {
        // fake socket cannot really send
      }
      sent.push(data);
    }
    await writer.flush();
    uninstall.uninstall();
    const text = existsSync(t.file) ? readFileSync(t.file, "utf8") : "";
    expect(text).toContain("GATEWAY  IDENTIFY gateway.discord.gg");
    expect(text).toContain("GATEWAY  VOICE_STATE_UPDATE gateway.discord.gg");
    expect(text).toContain("VOICE-GW IDENTIFY canada1234.discord.media");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain(FAKE_DISCORD_TOKEN);
    expect(text).not.toContain("voice-secret-token");
    expect(text).toMatch(/total=3 /);
  });
});

describe("API.log self-diagnosis and fallbacks", () => {
  it("writes the startup marker synchronously and reports the path", () => {
    const t = tempLog();
    const reports: string[] = [];
    const writer = new ApiLogWriter({ filePath: t.file, report: (line) => reports.push(line) });
    writer.startupMarkerSync(7);
    expect(readFileSync(t.file, "utf8")).toMatch(/START --- bot started \(pid 7\)/);
    expect(reports[0]).toBe(`[api-log] writing to ${t.file}`);
    expect(reports[1]).toBe(`[api-log] first write ok: ${t.file}`);
  });

  it("falls back to data\\API.log when the bot folder can't be written", async () => {
    const t = tempLog();
    // A file where a directory is expected makes every write below it fail.
    const blocker = path.join(t.dir, "blocker");
    writeFileSync(blocker, "x");
    const primary = path.join(blocker, "API.log");
    const fallback = path.join(t.dir, "data", "API.log");
    const reports: string[] = [];
    const writer = new ApiLogWriter({ filePath: primary, fallbackPaths: [fallback], report: (line) => reports.push(line) });
    writer.startupMarkerSync(1);
    expect(readFileSync(fallback, "utf8")).toContain("START --- bot started");
    expect(reports.some((line) => /^\[api-log\] write failed: E(NOTDIR|EXIST)/.test(line))).toBe(true);
    expect(reports).toContain(`[api-log] switched to ${fallback}`);
    expect(writer.currentPath()).toBe(fallback);
    writer.record({ type: "REST", method: "GET", target: "/api/v10/users/@me", status: 200, durationMs: 5 });
    await writer.flush();
    expect(readFileSync(fallback, "utf8")).toContain("GET /api/v10/users/@me");
  });

  it("rotates on the fallback path", async () => {
    const t = tempLog();
    const blocker = path.join(t.dir, "blocker");
    writeFileSync(blocker, "x");
    const fallback = path.join(t.dir, "data", "API.log");
    const writer = new ApiLogWriter({
      filePath: path.join(blocker, "API.log"),
      fallbackPaths: [fallback],
      maxBytes: 400,
      report: () => undefined,
    });
    writer.startupMarkerSync(1);
    for (let i = 0; i < 6; i += 1) {
      writer.record({ type: "GATEWAY", method: "HEARTBEAT", target: "gateway.discord.gg", status: null, durationMs: null });
      await writer.flush();
    }
    expect(existsSync(`${fallback}.1`)).toBe(true);
  });

  it("rate-limits repeated write errors to one per minute", async () => {
    const t = tempLog();
    const blocker = path.join(t.dir, "blocker");
    writeFileSync(blocker, "x");
    const reports: string[] = [];
    const writer = new ApiLogWriter({
      filePath: path.join(blocker, "API.log"),
      errorReportMs: 60_000,
      report: (line) => reports.push(line),
    });
    writer.startupMarkerSync(1);
    for (let i = 0; i < 3; i += 1) {
      writer.record({ type: "REST", method: "GET", target: "/x", status: 200, durationMs: 1 });
      await writer.flush();
    }
    const failures = reports.filter((line) => line.startsWith("[api-log] write failed"));
    expect(failures).toHaveLength(1);
  });

  it("lists fallback locations in order", async () => {
    const { fallbackLogPaths } = await import("../src/logging/apiLogSetup.js");
    const paths = fallbackLogPaths("/bot", { LOCALAPPDATA: "C:\\Users\\Admin\\AppData\\Local" });
    expect(paths[0]).toBe(path.join("/bot", "data", "API.log"));
    expect(paths[1]).toBe(path.join("C:\\Users\\Admin\\AppData\\Local", "DiscordMusicBot", "API.log"));
    expect(paths[2]).toMatch(/DiscordMusicBot[\\/]API\.log$/);
  });
});
