import { describe, expect, it } from "vitest";
import { parseDmCommand } from "../src/decision/commands.js";

describe("command parsing", () => {
  it.each([
    ["skip", "skip"],
    ["SKIP", "skip"],
    ["next", "skip"],
    ["skip all", "stop"],
    ["SKIP ALL", "stop"],
    ["!skip all", "stop"],
    ["!stop", "stop"],
    [".leave", "leave"],
    ["disconnect", "leave"],
    ["dc", "leave"],
    ["queue", "queue"],
    ["q", "queue"],
    ["pause", "pause"],
    ["resume", "resume"],
    ["unpause", "resume"],
  ] as const)("reads %s as %s", (text, name) => {
    expect(parseDmCommand(text)).toEqual({ kind: "control", name });
  });

  it("treats a song name as a request, including one that merely starts with a command", () => {
    expect(parseDmCommand("never gonna give you up")).toEqual({
      kind: "request",
      query: "never gonna give you up",
      explicitPlay: false,
    });
    expect(parseDmCommand("skip this song")).toEqual({
      kind: "request",
      query: "skip this song",
      explicitPlay: false,
    });
  });

  it("strips an explicit play verb", () => {
    expect(parseDmCommand("play radiohead creep")).toEqual({
      kind: "request",
      query: "radiohead creep",
      explicitPlay: true,
    });
    expect(parseDmCommand("play")).toEqual({ kind: "bare-play" });
  });

  it("reads remove with one or more queue numbers", () => {
    expect(parseDmCommand("remove 2")).toEqual({ kind: "control", name: "remove", positions: [2] });
    expect(parseDmCommand("rm 2, 4")).toEqual({ kind: "control", name: "remove", positions: [2, 4] });
    expect(parseDmCommand("remove")).toEqual({ kind: "control", name: "remove", positions: [] });
    expect(parseDmCommand("remove this song")).toEqual({
      kind: "request",
      query: "remove this song",
      explicitPlay: false,
    });
  });

  it("ignores blank messages and answers help", () => {
    expect(parseDmCommand("   ")).toEqual({ kind: "empty" });
    expect(parseDmCommand("help")).toEqual({ kind: "help" });
  });

  it("recognizes join and rejoin as a join command, not a song", () => {
    for (const text of ["join", "JOIN", "  join  ", "rejoin", "REJOIN", "!join", ".rejoin", "! rejoin"]) {
      expect(parseDmCommand(text)).toEqual({ kind: "join" });
    }
    expect(parseDmCommand("join the party")).toEqual({
      kind: "request",
      query: "join the party",
      explicitPlay: false,
    });
    expect(parseDmCommand("play join")).toEqual({
      kind: "request",
      query: "join",
      explicitPlay: true,
    });
  });
});
