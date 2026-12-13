import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "..");
const linux = process.platform === "linux";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const made: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `dmbot-${prefix}-`));
  made.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function write(file: string, text: string, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
}

/** A tarball like GitHub's: one top-level folder holding the files. */
function makeTarball(files: Record<string, string>, outFile: string): void {
  const src = tmp("tarsrc");
  for (const [name, text] of Object.entries(files)) write(path.join(src, "repo-sha", name), text);
  execFileSync("tar", ["-czf", outFile, "-C", src, "repo-sha"]);
}

/** A bot folder with the real scripts, a fake installed version, and the user's private files. */
function makeBotFolder(): string {
  const root = tmp("bot");
  for (const name of ["env.sh", "update.sh", "install-soloist.sh"]) {
    write(path.join(root, "scripts", name), readFileSync(path.join(REPO, "scripts", name), "utf8"), 0o755);
  }
  write(path.join(root, "update.json"), JSON.stringify({ repo: "acme/bot", branch: "spotify-linux" }));
  write(path.join(root, "package.json"), '{"name":"x"}');
  write(path.join(root, "package-lock.json"), "{}");
  mkdirSync(path.join(root, "node_modules"), { recursive: true });
  write(path.join(root, ".env"), "DISCORD_TOKEN=secret-not-for-updates\n");
  write(path.join(root, "data", ".discord-token"), "tok");
  write(path.join(root, "tools", "soloist", "soloist"), "binary");
  write(path.join(root, "my-notes.txt"), "untracked user file");
  return root;
}

function run(root: string, script: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync("bash", [path.join(root, "scripts", script), ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: root, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const updateEnv = (sha: string, tarball: string) => {
  const shaFile = path.join(tmp("sha"), "sha.txt");
  writeFileSync(shaFile, sha + "\n");
  return { DMBOT_UPDATE_SHA_URL: `file://${shaFile}`, DMBOT_UPDATE_TARBALL_URL: `file://${tarball}` };
};

describe.skipIf(!linux)("scripts/update.sh", () => {
  it("reports up to date when the installed version matches", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_A, "/nonexistent"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Up to date (aaaaaaa)");
  });

  it("--check exits 3 when an update exists and changes nothing", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    const result = run(root, "update.sh", ["--check"], updateEnv(SHA_B, "/nonexistent"));
    expect(result.status).toBe(3);
    expect(readFileSync(path.join(root, ".version-installed"), "utf8")).toBe(SHA_A);
  });

  it("only reports (no install) without a terminal and without --yes", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    const result = run(root, "update.sh", [], updateEnv(SHA_B, "/nonexistent"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("update.sh --yes");
    expect(readFileSync(path.join(root, ".version-installed"), "utf8")).toBe(SHA_A);
  });

  it("--mark-current records the newest commit", () => {
    const root = makeBotFolder();
    const result = run(root, "update.sh", ["--mark-current"], updateEnv(SHA_B, "/nonexistent"));
    expect(result.status).toBe(0);
    expect(readFileSync(path.join(root, ".version-installed"), "utf8")).toBe(SHA_B);
  });

  it("installs new files, keeps secrets and untracked files, and removes only files an earlier update installed", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    // An earlier update installed these two; "old-only.ts" is gone in the new version.
    write(path.join(root, "src", "old-only.ts"), "old");
    write(path.join(root, "src", "kept.ts"), "v1");
    writeFileSync(path.join(root, ".installed-files"), "src/old-only.ts\nsrc/kept.ts\n");
    const tarball = path.join(tmp("tb"), "u.tar.gz");
    makeTarball(
      {
        "package.json": '{"name":"x"}',
        "package-lock.json": "{}",
        "src/kept.ts": "v2",
        "src/new.ts": "new",
        "start-bot.sh": "#!/bin/bash\n",
        // Things an update must never overwrite even if the archive had them.
        ".env": "DISCORD_TOKEN=overwritten",
        "data/.discord-token": "overwritten",
        "tools/soloist/soloist": "overwritten",
      },
      tarball,
    );
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_B, tarball));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Updated to bbbbbbb");
    expect(readFileSync(path.join(root, "src", "kept.ts"), "utf8")).toBe("v2");
    expect(readFileSync(path.join(root, "src", "new.ts"), "utf8")).toBe("new");
    expect(existsSync(path.join(root, "src", "old-only.ts"))).toBe(false);
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("DISCORD_TOKEN=secret-not-for-updates\n");
    expect(readFileSync(path.join(root, "data", ".discord-token"), "utf8")).toBe("tok");
    expect(readFileSync(path.join(root, "tools", "soloist", "soloist"), "utf8")).toBe("binary");
    expect(readFileSync(path.join(root, "my-notes.txt"), "utf8")).toBe("untracked user file");
    expect(readFileSync(path.join(root, ".version-installed"), "utf8")).toBe(SHA_B);
    const manifest = readFileSync(path.join(root, ".installed-files"), "utf8").split("\n");
    expect(manifest).toContain("src/new.ts");
    expect(manifest).not.toContain(".env");
    expect(manifest.some((line) => line.startsWith("data/") || line.startsWith("tools/"))).toBe(false);
  });

  it("never deletes anything on the first update (no manifest yet)", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    write(path.join(root, "src", "stray.ts"), "stray");
    const tarball = path.join(tmp("tb"), "u.tar.gz");
    makeTarball({ "package.json": '{"name":"x"}', "package-lock.json": "{}", "src/a.ts": "a" }, tarball);
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_B, tarball));
    expect(result.status).toBe(0);
    expect(readFileSync(path.join(root, "src", "stray.ts"), "utf8")).toBe("stray");
  });

  it("ignores manifest entries that point outside the allowed files", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    writeFileSync(path.join(root, ".installed-files"), "../outside.txt\n.env\ndata/.discord-token\n/etc/hostname\n");
    const outside = path.join(path.dirname(root), "outside.txt");
    writeFileSync(outside, "keep");
    made.push(outside);
    const tarball = path.join(tmp("tb"), "u.tar.gz");
    makeTarball({ "package.json": '{"name":"x"}', "package-lock.json": "{}" }, tarball);
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_B, tarball));
    expect(result.status).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(readFileSync(path.join(root, ".env"), "utf8")).toContain("secret-not-for-updates");
    expect(readFileSync(path.join(root, "data", ".discord-token"), "utf8")).toBe("tok");
  });

  it("keeps the installed version when the download is not a valid update", () => {
    const root = makeBotFolder();
    writeFileSync(path.join(root, ".version-installed"), SHA_A);
    const tarball = path.join(tmp("tb"), "u.tar.gz");
    makeTarball({ "readme.txt": "no package.json" }, tarball);
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_B, tarball));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Keeping the version already installed");
    expect(readFileSync(path.join(root, ".version-installed"), "utf8")).toBe(SHA_A);
  });

  it("skips quietly when update.json has no real repository or GitHub is unreachable", () => {
    const root = makeBotFolder();
    write(path.join(root, "update.json"), JSON.stringify({ repo: "OWNER/REPO", branch: "x" }));
    expect(run(root, "update.sh", ["--yes"]).stdout).toContain("skipped");
    write(path.join(root, "update.json"), JSON.stringify({ repo: "acme/bot", branch: "spotify-linux" }));
    const result = run(root, "update.sh", ["--yes"], { DMBOT_UPDATE_SHA_URL: "file:///nonexistent/sha" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("could not reach GitHub");
  });

  it("points a git clone at git pull instead of overwriting it", () => {
    const root = makeBotFolder();
    mkdirSync(path.join(root, ".git"));
    const result = run(root, "update.sh", ["--yes"], updateEnv(SHA_B, "/nonexistent"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("git pull --ff-only");
  });
});

function soloistTarball(buildDate: string, works = true): string {
  const out = path.join(tmp("sol"), "s.tar.gz");
  const src = tmp("solsrc");
  const body = works
    ? `#!/bin/sh\necho "soloist 2.0.0.24 build 1 (${buildDate}) (gabc) (linux/x86_64)"\n`
    : "#!/bin/sh\nexit 1\n";
  write(path.join(src, "soloist"), body, 0o755);
  write(path.join(src, "THIRD_PARTY_LICENSES.txt"), "licenses");
  execFileSync("tar", ["-czf", out, "-C", src, "."]);
  return out;
}
const ymd = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");

describe.skipIf(!linux)("scripts/install-soloist.sh", () => {
  it("downloads Soloist when it is missing", () => {
    const root = makeBotFolder();
    rmSync(path.join(root, "tools"), { recursive: true });
    const result = run(root, "install-soloist.sh", ["--if-stale"], { DMBOT_SOLOIST_URL: `file://${soloistTarball(ymd(1))}` });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(path.join(root, "tools", "soloist", "soloist"), "utf8")).toContain("soloist 2.0.0.24");
    expect(existsSync(path.join(root, "tools", "soloist", "THIRD_PARTY_LICENSES.txt"))).toBe(true);
  });

  it("leaves a fresh build alone with --if-stale", () => {
    const root = makeBotFolder();
    write(path.join(root, "tools", "soloist", "soloist"), `#!/bin/sh\necho "soloist 1 build 1 (${ymd(10)}) x"\n`, 0o755);
    const result = run(root, "install-soloist.sh", ["--if-stale"], { DMBOT_SOLOIST_URL: "file:///nonexistent" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("10 days old; fine for now");
  });

  it("replaces a build that is over 60 days old", () => {
    const root = makeBotFolder();
    write(path.join(root, "tools", "soloist", "soloist"), `#!/bin/sh\necho "soloist 1 build 1 (${ymd(75)}) x"\n`, 0o755);
    const result = run(root, "install-soloist.sh", ["--if-stale"], { DMBOT_SOLOIST_URL: `file://${soloistTarball(ymd(2))}` });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(path.join(root, "tools", "soloist", "soloist"), "utf8")).toContain(`(${ymd(2)})`);
  });

  it("keeps the current build when the download does not run", () => {
    const root = makeBotFolder();
    write(path.join(root, "tools", "soloist", "soloist"), `#!/bin/sh\necho "soloist 1 build 1 (${ymd(80)}) x"\n`, 0o755);
    const result = run(root, "install-soloist.sh", ["--if-stale"], { DMBOT_SOLOIST_URL: `file://${soloistTarball(ymd(1), false)}` });
    expect(result.status).toBe(1);
    expect(readFileSync(path.join(root, "tools", "soloist", "soloist"), "utf8")).toContain(`(${ymd(80)})`);
  });
});

describe.skipIf(!linux)("scripts/env.sh helpers", () => {
  const sh = (root: string, script: string, env: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", `ROOT="${root}"; . "${REPO}/scripts/env.sh"; ${script}`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });

  it("reads plain, quoted, and commented values, and prefers the real environment", () => {
    const root = tmp("env");
    writeFileSync(path.join(root, ".env"), 'A=plain\nB="quoted value"\nC=with comment # note\nD=\nUPDATE_CHECK=off\n');
    expect(sh(root, "dotenv_get A").stdout).toBe("plain");
    expect(sh(root, "dotenv_get B").stdout).toBe("quoted value");
    expect(sh(root, "dotenv_get C").stdout).toBe("with comment");
    expect(sh(root, "dotenv_get D").stdout).toBe("");
    expect(sh(root, "dotenv_get MISSING").stdout).toBe("");
    expect(sh(root, "dotenv_get A", { A: "fromenv" }).stdout).toBe("fromenv");
    expect(sh(root, "setting_off UPDATE_CHECK; echo $?").stdout.trim()).toBe("0");
    expect(sh(root, "setting_off A; echo $?").stdout.trim()).toBe("1");
  });

  it("sets and replaces values safely, including odd characters, with mode 600", () => {
    const root = tmp("env");
    writeFileSync(path.join(root, ".env"), "A=old\nB=keep\n");
    const odd = 'p&ss\\w"rd$x #1';
    expect(sh(root, 'dotenv_set A "$V"; dotenv_set NEW "n"', { V: odd }).status).toBe(0);
    const text = readFileSync(path.join(root, ".env"), "utf8");
    expect(text).toBe(`A=${odd}\nB=keep\nNEW=n\n`);
    expect(text.match(/^A=/gm)).toHaveLength(1);
    const mode = execFileSync("stat", ["-c", "%a", path.join(root, ".env")], { encoding: "utf8" }).trim();
    expect(mode).toBe("600");
  });
});

describe.skipIf(!linux)("start-bot.sh", () => {
  function botWithFakeNode(nodeBody: string): string {
    const root = tmp("run");
    write(path.join(root, "start-bot.sh"), readFileSync(path.join(REPO, "start-bot.sh"), "utf8"), 0o755);
    for (const name of ["env.sh", "update.sh", "install-soloist.sh"]) {
      write(path.join(root, "scripts", name), readFileSync(path.join(REPO, "scripts", name), "utf8"), 0o755);
    }
    mkdirSync(path.join(root, "node_modules"), { recursive: true });
    write(path.join(root, ".env"), "UPDATE_CHECK=off\nSOLOIST_PATH=/bin/true\n");
    write(path.join(root, "tools", "node", "bin", "node"), nodeBody, 0o755);
    return root;
  }
  const start = (root: string) =>
    spawnSync("bash", [path.join(root, "start-bot.sh")], {
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: `/usr/bin:/bin`, HOME: root, DMBOT_RESTART_BASE_DELAY: "0" },
    });

  it("stops with exit code 78 when there is no token", () => {
    const root = botWithFakeNode("#!/bin/sh\nexit 0\n");
    const result = start(root);
    expect(result.status).toBe(78);
    expect(readFileSync(path.join(root, "bot.log"), "utf8")).toContain("no token in data/.discord-token");
  });

  it("gives the token to the bot through the environment only, and never logs it", () => {
    const root = botWithFakeNode(
      `#!/bin/sh\nif [ "$DISCORD_TOKEN" = "my-secret-token" ]; then echo "token reached the bot"; else echo "token missing"; fi\nexit 78\n`,
    );
    write(path.join(root, "data", ".discord-token"), "my-secret-token\n");
    const result = start(root);
    expect(result.status).toBe(78);
    const log = readFileSync(path.join(root, "bot.log"), "utf8");
    expect(log).toContain("token reached the bot");
    expect(log).not.toContain("my-secret-token");
    expect(result.stdout).not.toContain("my-secret-token");
    expect(log.match(/starting bot/g)).toHaveLength(3);
    expect(log).toContain("token rejected 3 times in a row");
  });

  it("restarts after a crash and starts the bot as 'node --import tsx src/index.ts'", () => {
    const root = botWithFakeNode(
      `#!/bin/sh\necho "args: $*"\nn=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count\nif [ "$n" -ge 3 ]; then exit 78; fi\nexit 1\n`,
    );
    write(path.join(root, "data", ".discord-token"), "t");
    const result = start(root);
    expect(result.status).toBe(78);
    const log = readFileSync(path.join(root, "bot.log"), "utf8");
    expect(log).toContain("args: --import tsx src/index.ts");
    expect(log.match(/bot exited code=1/g)).toHaveLength(2);
    // Two crashes, then three rejected-token exits: it restarts after the first two of those, then gives up.
    expect(log.match(/restarting in 0s/g)).toHaveLength(4);
    expect(log.match(/bot exited code=78/g)).toHaveLength(3);
  });
});
