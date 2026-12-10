import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("apiLogSetup runs under tsx", () => {
  it("index.ts starts with a side-effect import of apiLogSetup", () => {
    const source = readFileSync(path.join(root, "src", "index.ts"), "utf8");
    const firstStatement = source
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("//") && !line.startsWith("/*") && !line.startsWith("*"));
    // A named import whose binding is unused (import { apiLogWriter } from ...) is dropped by
    // tsx/esbuild, so apiLogSetup would never run. Only a side-effect import is safe.
    expect(firstStatement).toBe('import "./logging/apiLogSetup.js";');
  });

  it("loads the API log setup through the real tsx loader, not just vitest", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "api-log-startup-"));
    try {
      // Mirror index.ts: the setup import comes first, and nothing uses its exports.
      const indexSource = readFileSync(path.join(root, "src", "index.ts"), "utf8");
      const firstImport = indexSource.split("\n").find((line) => line.trim().startsWith("import"))!.trim();
      const setupPath = path.join(root, "src", "logging", "apiLogSetup.ts").replace(/\\/g, "/");
      const entry = path.join(dir, "entry.mts");
      writeFileSync(
        entry,
        `${firstImport.replace('"./logging/apiLogSetup.js"', JSON.stringify(setupPath))}\nconsole.log("entry body ran");\n`,
      );
      const result = spawnSync(process.execPath, ["--import", "tsx", entry], {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, DISCORD_TOKEN: "", SPOTIFY_SOLOIST_API_KEY: "", SPOTIFY_CLIENT_SECRET: "" },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("[api-log] writing to ");
      expect(result.stdout).toContain("[api-log] first write ok");
      expect(result.stdout).toContain("entry body ran");
      expect(result.stdout.indexOf("[api-log] writing to ")).toBeLessThan(result.stdout.indexOf("entry body ran"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
