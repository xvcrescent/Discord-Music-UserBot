import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface UdpClient {
  send(packet: Buffer): Promise<unknown>;
}

interface UdpClientConstructor {
  prototype: UdpClient & { __outboundAudioHooked?: boolean };
}

let lastAudioPacketAt: number | null = null;
let audioPacketCount = 0;

/** RTP packets start with version 2 (top two bits 10). IP discovery starts with 0x0001. */
export function isRtpAudioPacket(packet: unknown): boolean {
  if (!Buffer.isBuffer(packet) || packet.length < 12) return false;
  return (packet[0]! & 0xc0) === 0x80;
}

export function noteOutboundAudioPacket(now = Date.now()): void {
  lastAudioPacketAt = now;
  audioPacketCount += 1;
}

export function lastOutboundAudioPacketAt(): number | null {
  return lastAudioPacketAt;
}

export function outboundAudioPacketCount(): number {
  return audioPacketCount;
}

export function installOutboundAudioMonitor(): void {
  const VoiceUDP = require(
    "@trickstarcandina/discordjs-selfbot/src/client/voice/networking/VoiceUDPClient.js",
  ) as UdpClientConstructor;
  const proto = VoiceUDP.prototype;
  if (proto.__outboundAudioHooked) return;
  const original = proto.send;
  proto.send = function sendWithMonitor(packet: Buffer) {
    const result = original.call(this, packet);
    return Promise.resolve(result).then((value) => {
      if (isRtpAudioPacket(packet)) noteOutboundAudioPacket();
      return value;
    });
  };
  proto.__outboundAudioHooked = true;
}

export const SILENT_OUTPUT_MS = 8_000;

export function outputIsSilent(input: {
  now: number;
  playbackStartedAt: number;
  lastAudioPacketAt: number | null;
  stallMs?: number;
}): boolean {
  const stallMs = input.stallMs ?? SILENT_OUTPUT_MS;
  const anchor =
    input.lastAudioPacketAt !== null && input.lastAudioPacketAt >= input.playbackStartedAt
      ? input.lastAudioPacketAt
      : input.playbackStartedAt;
  return input.now - anchor >= stallMs;
}
