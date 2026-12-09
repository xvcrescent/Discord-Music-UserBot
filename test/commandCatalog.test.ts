import { describe, expect, it } from "vitest";
import * as catalog from "../src/decision/commandCatalog.js";
import { COMMAND_CATEGORIES, formatHelpText } from "../src/decision/commandCatalog.js";
import { parseDmCommand } from "../src/decision/commands.js";

describe("command catalog", () => {
  it("lists each command on its own line under a category", () => {
    const help = formatHelpText();
    expect(help).toContain("**Playback**");
    expect(help).toContain("**Queue**");
    expect(help).toContain("**Voice**");
    expect(help).toContain("**Sound**");
    expect(help).not.toMatch(/Commands: skip, stop/);
    const commandLines = help.split("\n").filter((line) => line.startsWith("• "));
    const commandCount = COMMAND_CATEGORIES.reduce((sum, category) => sum + category.commands.length, 0);
    expect(commandLines).toHaveLength(commandCount);
    expect(help).toContain("`join`");
    expect(help).toContain("`rejoin`");
    const voiceBlock = help.split("**Voice**")[1]?.split("**")[0] ?? "";
    const voiceCommands = voiceBlock.split("\n").filter((line) => line.startsWith("• "));
    expect(voiceCommands.some((line) => line.includes("`join`"))).toBe(true);
    expect(voiceCommands.some((line) => line.includes("`leave`"))).toBe(true);
  });

  it("keeps every command the YouTube version had, plus the Spotify ones", () => {
    const usages = COMMAND_CATEGORIES.flatMap((category) => category.commands.map((command) => command.usage));
    for (const usage of [
      "play <song>", "liked songs", "skip", "pause", "resume", "stop", "skip all", "queue", "remove <number>",
      "join", "leave", "eq", "bass", "treble", "volume", "help",
    ]) {
      expect(usages).toContain(usage);
    }
    for (const usage of ["previous", "now playing", "shuffle [on|off]", "repeat [off|all|song]", "status"]) {
      expect(usages).toContain(usage);
    }
    expect(formatHelpText()).toContain("**Spotify**");
    expect(formatHelpText()).not.toMatch(/youtube/i);
  });

  it("every listed command and alias parses as a command, not a song request", () => {
    for (const category of COMMAND_CATEGORIES) {
      for (const command of category.commands) {
        for (const name of [command.usage, ...(command.aliases ?? [])]) {
          const word = name.replace(/\s*[<\[].*$/, "");
          if (word === "play" || word === "liked songs") continue;
          expect(parseDmCommand(word).kind, name).not.toBe("request");
        }
      }
    }
  });

  it("has no profile bio text: commands only go in the DM help", () => {
    expect(Object.keys(catalog)).not.toContain("formatBioText");
  });
});
