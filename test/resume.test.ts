import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OTHER_ACCOUNT_RESUME_LOG,
  clearResumeState,
  planStartupResume,
  readResumeState,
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

function state(playing: boolean): ResumeState {
  return { savedAt: 1_000, presence, playing };
}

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
  it("starts fresh when resume.json and the old now-playing.json were saved by another account", () => {
    const plan = planStartupResume({
      currentUserId: NEW_ACCOUNT,
      resume: { savedByUserId: OLD_ACCOUNT },
      legacy: { savedByUserId: OLD_ACCOUNT },
    });
    expect(plan).toEqual({ resume: false, discard: true, discardLegacy: true, otherAccount: true });
  });

  it("starts fresh when saved state has no account id", () => {
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: {}, legacy: {} });
    expect(plan.resume).toBe(false);
    expect(plan.discard).toBe(true);
    expect(plan.otherAccount).toBe(true);
  });

  it("does nothing on a clean install", () => {
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: null, legacy: null });
    expect(plan).toEqual({ resume: false, discard: false, discardLegacy: false, otherAccount: false });
  });

  it("rejoins from resume.json saved by the same account", () => {
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: { savedByUserId: NEW_ACCOUNT } });
    expect(plan.resume).toBe(true);
    expect(plan.discard).toBe(false);
    expect(plan.otherAccount).toBe(false);
  });

  it("always deletes the YouTube version's now-playing.json, even from the same account", () => {
    const plan = planStartupResume({
      currentUserId: NEW_ACCOUNT,
      resume: null,
      legacy: { savedByUserId: NEW_ACCOUNT },
    });
    expect(plan.resume).toBe(false);
    expect(plan.discardLegacy).toBe(true);
    expect(plan.otherAccount).toBe(false);
  });

  it("uses the agreed log line", () => {
    expect(OTHER_ACCOUNT_RESUME_LOG).toBe("[resume] saved state belongs to another account; starting fresh");
  });
});

describe("resume.json on disk", () => {
  it("round-trips the account id and playing flag, and the discarded file is deleted", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "resume-account-"));
    const file = path.join(dir, "resume.json");
    writeResumeState(file, { ...state(true), savedByUserId: OLD_ACCOUNT });
    const loaded = readResumeState(file);
    expect(loaded?.savedByUserId).toBe(OLD_ACCOUNT);
    expect(loaded?.playing).toBe(true);
    const plan = planStartupResume({ currentUserId: NEW_ACCOUNT, resume: loaded });
    expect(plan.resume).toBe(false);
    if (plan.discard) clearResumeState(file);
    expect(existsSync(file)).toBe(false);
  });

  it("an old resume.json without savedByUserId is discarded for any account", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "resume-legacy-"));
    const file = path.join(dir, "resume.json");
    writeFileSync(file, JSON.stringify(state(false)));
    const loaded = readResumeState(file);
    expect(loaded).not.toBeNull();
    expect(planStartupResume({ currentUserId: OLD_ACCOUNT, resume: loaded }).resume).toBe(false);
  });

  it("reads a YouTube-era resume.json (queue fields) without crashing and treats it as not playing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "resume-youtube-"));
    const file = path.join(dir, "resume.json");
    writeFileSync(
      file,
      JSON.stringify({ savedByUserId: NEW_ACCOUNT, savedAt: 5, seekSeconds: 12, presence, current: { title: "x" }, upcoming: [] }),
    );
    expect(readResumeState(file)).toEqual({ savedByUserId: NEW_ACCOUNT, savedAt: 5, presence, playing: false });
  });
});

describe("automatic resume is silent", () => {
  it("the startup resume in src/index.ts never sends a message", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const start = source.indexOf("function resumeSavedPlayback(): void {");
    const end = source.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, end);
    expect(body).toContain("OTHER_ACCOUNT_RESUME_LOG");
    expect(body).not.toContain("notify(");
    expect(body).not.toContain(".send(");
  });
});
