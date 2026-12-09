import { describe, expect, it } from "vitest";
import { COMMAND_CATEGORIES, formatBioText, formatHelpText } from "../src/decision/commandCatalog.js";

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

  it("builds a bio that fits Discord's 300 character limit and uses the same categories", () => {
    const bio = formatBioText();
    expect(bio.length).toBeLessThanOrEqual(300);
    for (const category of COMMAND_CATEGORIES) {
      expect(bio).toContain(category.name);
      for (const command of category.commands) {
        expect(bio).toContain(command.usage);
      }
    }
  });
});
