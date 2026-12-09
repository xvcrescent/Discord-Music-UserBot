/**
 * Pure helpers for voice and gateway self-healing. Kept free of Discord imports
 * so the decisions can be unit tested.
 */

/** Exponential backoff: base, 2x, 4x ... capped at max. `failures` is the number of failures so far (0 = no wait beyond base). */
export function voiceBackoffMs(failures: number, baseMs = 2000, maxMs = 30000): number {
  const n = Math.max(0, Math.floor(failures));
  return Math.min(maxMs, baseMs * 2 ** Math.min(n, 10));
}

/**
 * True when an error means the current voice session/endpoint cannot be reused:
 * Discord rejected the session (4006), the media websocket ran out of retries,
 * or the TLS/TCP connection to the voice server keeps dropping. The cure is a
 * full leave (gateway op 4 with a null channel), a pause, and a fresh join.
 */
export function isStaleVoiceSessionError(message: string): boolean {
  return /\b4006\b|session is no longer valid|ATTEMPTS_EXCEEDED|VOICE_CONNECTION_TIMEOUT|secure TLS connection|socket disconnected|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|WS_NOT_OPEN|4017|4004/i.test(
    message,
  );
}

/** Host and port of a voice endpoint like "c-ord16-abc.discord.media:2087". Never contains secrets. */
export function describeVoiceEndpoint(endpoint: string | null | undefined): string {
  if (!endpoint) return "none";
  return endpoint.replace(/^wss?:\/\//, "").replace(/\/.*$/, "");
}

export type GatewayVerdict = "ok" | "starting" | "not-ready" | "zombie" | "disconnected";

export interface GatewayHealthInput {
  now: number;
  processStartedAt: number;
  /** Time of the last sign of life: any dispatch, heartbeat ack, READY or RESUMED. */
  lastAliveAt: number;
  /** discord.js Status value of shard 0, or undefined if unknown. 0 = Ready. */
  shardStatus: number | undefined;
  /** When the shard was last seen not Ready, or null if it is Ready. */
  notReadySince: number | null;
  startupGraceMs?: number;
  notReadyLimitMs?: number;
  silentLimitMs?: number;
}

export const SHARD_STATUS_READY = 0;
export const SHARD_STATUS_DISCONNECTED = 5;

/**
 * Decide whether the gateway shard is dead. Heartbeats come about every 41s, so
 * silence for 2+ intervals means a zombie socket the library has not noticed.
 */
export function judgeGateway(input: GatewayHealthInput): GatewayVerdict {
  const startupGraceMs = input.startupGraceMs ?? 120_000;
  const notReadyLimitMs = input.notReadyLimitMs ?? 90_000;
  const silentLimitMs = input.silentLimitMs ?? 120_000;
  if (input.shardStatus === SHARD_STATUS_DISCONNECTED) return "disconnected";
  if (input.now - input.processStartedAt < startupGraceMs) return "starting";
  if (input.shardStatus !== undefined && input.shardStatus !== SHARD_STATUS_READY) {
    if (input.notReadySince !== null && input.now - input.notReadySince > notReadyLimitMs) return "not-ready";
    return "ok";
  }
  if (input.now - input.lastAliveAt > silentLimitMs) return "zombie";
  return "ok";
}
