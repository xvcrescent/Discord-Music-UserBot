import { describe, expect, it } from "vitest";
import { createFailureReporter, formatFailures } from "../src/playback/failureReport.js";

function harness() {
  const sent: Array<[string, string]> = [];
  const timers: Array<{ fn: () => void; cancelled: boolean }> = [];
  const reporter = createFailureReporter({
    send: (channel, text) => sent.push([channel, text]),
    schedule: (fn) => {
      const timer = { fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
  });
  return { reporter, sent, timers };
}

const blocked = "YouTube is blocking this PC as a bot. Add youtube-cookies.txt to the data folder, then send resume.";

describe("grouped failure messages", () => {
  it("keeps a single failure as one short message after the quiet period", () => {
    const { reporter, sent, timers } = harness();
    reporter.fail({ replyChannelId: "c1", label: "A — a" }, "Video unavailable.");
    expect(sent).toEqual([]);
    timers.filter((t) => !t.cancelled).forEach((t) => t.fn());
    expect(sent).toEqual([["c1", "Couldn't play A — a. Video unavailable."]]);
  });

  it("sends ONE message for a run of failures, with the pause note", () => {
    const { reporter, sent } = harness();
    for (const label of ["A", "B", "C", "D", "E"]) reporter.fail({ replyChannelId: "c1", label }, blocked);
    expect(sent).toEqual([]);
    reporter.paused("c1");
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toBe(`Couldn't play 5 tracks in a row (A, B, +3 more). ${blocked} Paused. Send resume or skip to continue.`);
    expect(sent[0][1]).not.toMatch(/\n/);
  });

  it("reports earlier failures when the next track plays, and keeps channels apart", () => {
    const { reporter, sent } = harness();
    reporter.fail({ replyChannelId: "c1", label: "A" }, "x");
    reporter.fail({ replyChannelId: "c2", label: "B" }, "y");
    reporter.flush("c1");
    expect(sent).toEqual([["c1", "Couldn't play A. x"]]);
    expect(reporter.pendingCount("c2")).toBe(1);
  });

  it("lists at most two different reasons", () => {
    expect(formatFailures(["A", "B", "C"], ["r1", "r2", "r3", "r1"], false)).toBe("Couldn't play 3 tracks in a row (A, B, +1 more). r1 / r2");
  });

  it("still says it paused when nothing was held", () => {
    const { reporter, sent } = harness();
    reporter.paused("c1");
    expect(sent[0][1]).toContain("Paused after several tracks failed");
  });
});
