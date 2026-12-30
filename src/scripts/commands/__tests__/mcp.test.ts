import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMcpPassword } from "../../../lib/mcp-password";
import { resetSecretCache } from "../../../lib/web/auth";
import { setRunCommandForTests } from "../../../lib/run-command";
import { mcpCommand } from "../mcp";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const URL = "http://localhost:4321/mcp";

let home: string;
let binDir: string;
let callLog: string;
const ENV_KEYS = ["HOME", "PATH", "PORT", "CLAUDE_CONFIG_DIR", "FAKE_CDP_CLI_SCRIPT"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let logSpy: ReturnType<typeof spyOn>;

/**
 * A fake `claude`, run in-process (a real process start costs ~30ms each), that
 * keeps `mcp add/remove --scope user` state in $HOME/.claude.json the way
 * Claude Code does: add refuses an existing name, remove refuses a missing one.
 * A stub on PATH lets whichClaude find it.
 */
async function fakeClaude(argv: string[]) {
  const [, cmd, ...rest] = argv.slice(1);
  appendFileSync(callLog, ["mcp", cmd, ...rest].join(" ") + "\n");
  const file = join(home, ".claude.json");
  const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const servers = (config.mcpServers ??= {});
  const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
  const name = positional[0]!;
  if (cmd === "add") {
    if (servers[name]) return { exitCode: 1, stderr: "already exists" };
    const header = rest[rest.indexOf("--header") + 1]!;
    const i = header.indexOf(":");
    servers[name] = { type: "http", url: positional[1], headers: { [header.slice(0, i)]: header.slice(i + 1).trim() } };
  } else if (cmd === "remove") {
    if (!servers[name]) return { exitCode: 1, stderr: "no such server" };
    delete servers[name];
  }
  writeFileSync(file, JSON.stringify(config));
  return { exitCode: 0, stderr: "" };
}

/** The committed fake CLI under the name `claude`: macOS scans a newly written executable on its first run (~40ms). */
const FAKE_CLI = join(import.meta.dir, "../../../lib/__tests__/fixtures/fake-cdp-bin/use-cdp-cli");

function installClaudeOnPath(script = "exit 0") {
  const scriptPath = join(home, "behaviour.sh");
  testEnv.set("FAKE_CDP_CLI_SCRIPT", scriptPath);
  writeFileSync(scriptPath, `${script}\n`);
  symlinkSync(FAKE_CLI, join(binDir, "claude"));
}

function installFakeClaude() {
  installClaudeOnPath();
  setRunCommandForTests(fakeClaude);
}

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [];
}

function servers(): Record<string, { url?: string; headers?: Record<string, string> }> {
  const file = join(home, ".claude.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).mcpServers ?? {} : {};
}

function seedServers(entries: Record<string, unknown>) {
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: entries }));
}

const run = (args: Record<string, boolean>) => mcpCommand.execute(args as any) as Promise<{ success: boolean; message?: string }>;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "use-code-cli-mcp-cmd-")));
  binDir = join(home, "bin");
  mkdirSync(binDir);
  callLog = join(home, "calls.log");
  testEnv.set("HOME", home);
  testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
  testEnv.set("PORT", "4321");
  testEnv.unset("CLAUDE_CONFIG_DIR");
  resetSecretCache();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  setRunCommandForTests(undefined);
  logSpy.mockRestore();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) testEnv.unset(key);
    else testEnv.set(key, saved[key]);
  }
  resetSecretCache();
  rmSync(home, { recursive: true, force: true });
});

describe("mcp --install", () => {
  it("adds one user-scope entry with a working password", async () => {
    installFakeClaude();
    expect((await run({ install: true })).success).toBe(true);

    expect(Object.keys(servers())).toEqual(["counter"]);
    const entry = servers().counter!;
    expect(entry.url).toBe(URL);
    expect(await checkMcpPassword(entry.headers!.Authorization!.replace("Bearer ", ""))).toBe("ok");
  });

  it("is idempotent: a second run changes nothing", async () => {
    installFakeClaude();
    await run({ install: true });
    const before = servers();
    const callsBefore = calls().length;

    const result = await run({ install: true });
    expect(result.success).toBe(true);
    expect(result.message).toContain("already");
    expect(servers()).toEqual(before);
    expect(calls().length).toBe(callsBefore);
  });

  it("with --reset-password replaces the entry, still only one", async () => {
    installFakeClaude();
    await run({ install: true });
    const oldAuth = servers().counter!.headers!.Authorization;

    expect((await run({ install: true, "reset-password": true })).success).toBe(true);
    expect(Object.keys(servers())).toEqual(["counter"]);
    expect(servers().counter!.headers!.Authorization).not.toBe(oldAuth);
  });

  it("replaces a stale entry and any other name pointing at the same URL", async () => {
    installFakeClaude();
    seedServers({
      counter: { type: "http", url: URL, headers: { Authorization: "Bearer stale" } },
      "my-counter": { type: "http", url: URL, headers: {} },
      other: { type: "http", url: "http://localhost:9999/mcp" },
    });
    expect((await run({ install: true })).success).toBe(true);
    expect(Object.keys(servers()).sort()).toEqual(["counter", "other"]);
    expect(servers().counter!.headers!.Authorization).not.toBe("Bearer stale");
  });

  it("leaves the password alone when claude is not on PATH", async () => {
    const result = await run({ install: true });
    expect(result.success).toBe(false);
    expect(result.message).toContain("claude not found");
    expect(await checkMcpPassword("x")).toBe("not-set");
  });

  it("reports a failed add and prints the line to run by hand", async () => {
    // The one test that starts the real process: its exit code and stderr reach the message.
    installClaudeOnPath('echo "add went wrong" >&2; exit 3');
    const result = await run({ install: true });
    expect(result.success).toBe(false);
    expect(result.message).toContain("add went wrong");
    expect(result.message).not.toContain("exit 3");
    const printed = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(printed.some((line: string) => line.startsWith("claude mcp add --scope user"))).toBe(true);
  });
});

describe("mcp --reset-password", () => {
  it("does not touch Claude Code", async () => {
    installFakeClaude();
    expect((await run({ "reset-password": true })).success).toBe(true);
    expect(calls()).toEqual([]);
  });
});

describe("mcp --uninstall", () => {
  it("removes every entry for this endpoint and keeps the password", async () => {
    installFakeClaude();
    await run({ install: true });
    seedServers({ ...servers(), alias: { type: "http", url: URL }, other: { type: "http", url: "http://x/mcp" } });
    const password = servers().counter!.headers!.Authorization!.replace("Bearer ", "");

    expect((await run({ uninstall: true })).success).toBe(true);
    expect(Object.keys(servers())).toEqual(["other"]);
    expect(await checkMcpPassword(password)).toBe("ok");
  });

  it("succeeds with nothing to remove", async () => {
    installFakeClaude();
    const result = await run({ uninstall: true });
    expect(result.success).toBe(true);
    expect(result.message).toContain("nothing to remove");
    expect(calls()).toEqual([]);
  });

  it("refuses to combine with --install", async () => {
    installFakeClaude();
    expect((await run({ uninstall: true, install: true })).success).toBe(false);
    expect(calls()).toEqual([]);
  });
});
