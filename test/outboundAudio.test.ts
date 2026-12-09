import { describe, expect, it } from "vitest";
import { isRtpAudioPacket, outputIsSilent } from "../src/discord/outboundAudio.js";

describe("outbound audio packets", () => {
  it("counts RTP packets and ignores IP discovery", () => {
    const rtp = Buffer.alloc(12);
    rtp[0] = 0x80;
    const discovery = Buffer.alloc(74);
    discovery[0] = 0x00;
    discovery[1] = 0x01;
    expect(isRtpAudioPacket(rtp)).toBe(true);
    expect(isRtpAudioPacket(discovery)).toBe(false);
  });

  it("is silent when no RTP packet has been sent since playback started", () => {
    const started = 1_000;
    expect(outputIsSilent({ now: started + 7_999, playbackStartedAt: started, lastAudioPacketAt: null })).toBe(false);
    expect(outputIsSilent({ now: started + 8_000, playbackStartedAt: started, lastAudioPacketAt: null })).toBe(true);
  });

  it("is silent when the last packet is older than the stall window", () => {
    const started = 1_000;
    const last = 5_000;
    expect(outputIsSilent({ now: last + 7_000, playbackStartedAt: started, lastAudioPacketAt: last })).toBe(false);
    expect(outputIsSilent({ now: last + 8_000, playbackStartedAt: started, lastAudioPacketAt: last })).toBe(true);
  });

  it("ignores packets from before this track started", () => {
    const started = 10_000;
    const previousTrack = 1_000;
    expect(
      outputIsSilent({ now: started + 8_000, playbackStartedAt: started, lastAudioPacketAt: previousTrack }),
    ).toBe(true);
  });
});
