import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OTHER_ACCOUNT_RESUME_LOG,
  clearResumeState,
  planStartupResume,
  readResumeState,
  resumedTracks,
  savedStateOwner,
  writeResumeState,
  type ResumeState,
} from "../src/playback/resume.js";

const presence = {
  guildId: "g",
  guildName: "Guild",
  channelId: "c",
  channelName: "General",
};

function state(seekSeconds: number): ResumeState {
  return {
    savedAt: 1_000,
    seekSeconds,
    presence,
    current: {
      title: "Stop and Stare",
      artist: "YQ",
      searchQuery: "Stop and Stare",
      directUrl: "/tmp/audio",
      requestedBy: "1",
      replyChannelId: "2",
      announce: true,
    },
    upcoming: [
      {
        title: "Next",
        artist: null,
        searchQuery: "Next",
        directUrl: null,
        requestedBy: "1",
        replyChannelId: "2",
        announce: true,
      },
    ],
  };
}

describe("resume after restart", () => {
  it("keeps the timestamp saved at shutdown and does not add offline time", () => {
    const tracks = resumedTracks(state(42.5));
    expect(tracks[0]?.seekSeconds).toBe(42.5);
    expect(tracks[0]?.announce).toBe(false);
    expect(tracks.map((track) => track.title)).toEqual(["Stop and Stare", "Next"]);
  });
});


const OLD_ACCOUNT = "1578358719639584850";
const NEW_ACCOUNT = "1580211329111691309";

describe("saved playback belongs to the logged-in account", () => {
  it("treats a matching saved id as the same account", () => {
    expect(savedStateOwner({ savedByUserId: NEW_ACCOUNT }, NEW_ACCOUNT)).toBe("same-account");
  });

  it("treats a different saved id as another account", () => {
    expect(savedStateOwner({ savedByUserId: OLD_ACCOUNT }, NEW_ACCOUNT)).toBe("other-account");
  });

  it("treats a missing saved id (older files) as another account", () => {
    expect(savedStateOwner({}, NEW_ACCOUNT)).toBe("other-account");
  });

  it("treats an unknown current user as another account", () => {
    expect(savedStateOwner({ savedByUserId: NEW_ACCOUNT }, null)).toBe("other-account");
  });

  it("reports missing when there is no saved state", () => {
    expect(savedStateOwner(null, NEW_ACCOUNT)).toBe("missing");
  });
});

describe("startup resume plan", () => {
  it("starts fresh when resume.json and now-playing.json were saved by another account", () => {
    const plan = planStartupResume({
      currentUserId: NEW_ACCOUNT,
      resume: { savedByUserId: OLD_ACCOUNT },
      nowPlaying: { savedByUserId: OLD_ACCOUNT },
    });
    expect(plan).toEqual({ resumeFrom: null, discardResume: true, discardNowPlaying: true, otherAccount: true });
  });

  it("starts fresh when saved state has no account id", () => {
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: {}, nowPlaying: {} });
    expect(plan.resumeFrom).toBeNull();
    expect(plan.discardResume).toBe(true);
    expect(plan.discardNowPlaying).toBe(true);
  });

  it("does nothing on a clean install", () => {
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: null, nowPlaying: null });
    expect(plan).toEqual({ resumeFrom: null, discardResume: false, discardNowPlaying: false, otherAccount: false });
  });

  it("resumes resume.json saved by the same account", () => {
    const plan = planStartupResume({
      currentUserId: NEW_ACCOUNT,
      resume: { savedByUserId: NEW_ACCOUNT },
      nowPlaying: null,
    });
    expect(plan.resumeFrom).toBe("resume");
    expect(plan.otherAccount).toBe(false);
  });

  it("falls back to now-playing.json saved by the same account and drops a foreign resume.json", () => {
    const plan = planStartupResume({
      currentUserId: NEW_ACCOUNT,
      resume: { savedByUserId: OLD_ACCOUNT },
      nowPlaying: { savedByUserId: NEW_ACCOUNT },
    });
    expect(plan.resumeFrom).toBe("now-playing");
    expect(plan.discardResume).toBe(true);
    expect(plan.discardNowPlaying).toBe(false);
  });

  it("uses the agreed log line", () => {
    expect(OTHER_ACCOUNT_RESUME_LOG).toBe("[resume] saved state belongs to another account; starting fresh");
  });
});

describe("resume.json account id on disk", () => {
  it("round-trips savedByUserId and the discarded file is deleted", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "resume-account-"));
    const file = path.join(dir, "resume.json");
    writeResumeState(file, { ...state(5), savedByUserId: OLD_ACCOUNT });
    const loaded = readResumeState(file);
    expect(loaded?.savedByUserId).toBe(OLD_ACCOUNT);
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: loaded, nowPlaying: null });
    expect(plan.resumeFrom).toBeNull();
    if (plan.discardResume) clearResumeState(file);
    expect(existsSync(file)).toBe(false);
  });

  it("an old resume.json without savedByUserId is discarded for any account", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "resume-legacy-"));
    const file = path.join(dir, "resume.json");
    writeFileSync(file, JSON.stringify(state(5)));
    const loaded = readResumeState(file);
    expect(loaded).not.toBeNull();
    expect(planStartupResume({ currentUserId: OLD_ACCOUNT, resume: loaded, nowPlaying: null }).resumeFrom).toBeNull();
  });
});

/** Body of a top-level `onX: (track...) => { ... },` callback in src/index.ts. */
function indexCallbackBody(name: "onStart" | "onError"): string {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const start = source.indexOf(`  ${name}: (track`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n  },\n", start);
  return source.slice(start, end);
}

describe("automatic resume is silent", () => {
  it("marks the current and queued tracks silent so nothing is posted", () => {
    const tracks = resumedTracks(state(10));
    expect(tracks.every((track) => track.silent === true && track.announce === false)).toBe(true);
  });

  it("only skips \"Now playing\" for silent tracks; their failures are still posted", () => {
    expect(indexCallbackBody("onStart")).toContain("if (track.silent) return;");
    const onError = indexCallbackBody("onError");
    expect(onError).not.toContain("silent");
    expect(onError).toContain("`Couldn't play ${trackLabel(track)}. ${publicError(error, secrets)}`");
  });
});
