import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDP_ABORTED_STDERR, connectAuto, runCdpCli } from "../cdp-cli";

// A fake use-cdp-cli first on PATH: the real CLI (and the real browser) is never touched.
// The fake is a committed fixture, not written per run: macOS scans every new
// executable on its first run (~40ms). Each case writes only the plain
// behaviour script the fake sources.
const binDir = join(import.meta.dir, "fixtures", "fake-cdp-bin");
let savedPath: string | undefined;
let savedScript: string | undefined;
let tmpDir: string;
let scriptFile: string;
let emptyDir: string;
function fakeCli(script: string) {
  writeFileSync(scriptFile, `${script}\n`);
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "cdp-cli-"));
  scriptFile = join(tmpDir, "behaviour.sh");
  emptyDir = mkdtempSync(join(tmpdir(), "cdp-cli-empty-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  rmSync(emptyDir, { recursive: true, force: true });
});
beforeEach(() => {
  savedPath = process.env.PATH;
  savedScript = process.env.FAKE_CDP_CLI_SCRIPT;
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
  process.env.FAKE_CDP_CLI_SCRIPT = scriptFile;
});
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedScript === undefined) delete process.env.FAKE_CDP_CLI_SCRIPT;
  else process.env.FAKE_CDP_CLI_SCRIPT = savedScript;
});

describe("runCdpCli", () => {
  it("passes the args, appends --json and collects stdout, stderr and the exit code", async () => {
    fakeCli('echo "$@"; echo oops >&2; exit 3');
    expect(await runCdpCli(["tab"])).toEqual({ stdout: "tab --json\n", stderr: "oops\n", exitCode: 3 });
  });

  it("throws when the binary is not on PATH", async () => {
    process.env.PATH = emptyDir;
    await expect(runCdpCli(["tab"])).rejects.toThrow();
  });

  it("S3d: an already-aborted signal never spawns the CLI", async () => {
    const marker = join(tmpDir, "spawned");
    fakeCli(`touch ${marker}`);
    const ac = new AbortController();
    ac.abort();
    expect(await runCdpCli(["tab"], { signal: ac.signal })).toEqual({ stdout: "", stderr: CDP_ABORTED_STDERR, exitCode: null });
    await Bun.sleep(50);
    expect(existsSync(marker)).toBe(false);
  });

  it("S3d: an abort mid-run kills the CLI and resolves at once as aborted", async () => {
    const marker = join(tmpDir, "finished");
    fakeCli(`sleep 2; touch ${marker}; echo '{"success":true}'`);
    const ac = new AbortController();
    const started = Date.now();
    const run = runCdpCli(["eval", "x"], { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    expect(await run).toEqual({ stdout: "", stderr: CDP_ABORTED_STDERR, exitCode: null });
    expect(Date.now() - started).toBeLessThan(1500);
    // The killed CLI never reached its later step.
    await Bun.sleep(2200);
    expect(existsSync(marker)).toBe(false);
  });

  it("S3d: a signal that never aborts changes nothing", async () => {
    fakeCli('echo "$@"');
    expect(await runCdpCli(["tab"], { signal: new AbortController().signal })).toEqual({ stdout: "tab --json\n", stderr: "", exitCode: 0 });
  });
});

describe("connectAuto", () => {
  it("runs connect (no --auto) and is true on success:true", async () => {
    fakeCli('[ "$*" = "connect --json" ] && echo \'{"success":true}\'');
    expect(await connectAuto()).toBe(true);
  });

  it("does not leak this server's PORT into the CLI (PORT is the browser's CDP port there)", async () => {
    const savedPort = process.env.PORT;
    process.env.PORT = "3000";
    try {
      fakeCli('[ "$*" = "connect --json" ] && [ -z "$PORT" ] && echo \'{"success":true}\'');
      expect(await connectAuto()).toBe(true);
    } finally {
      if (savedPort === undefined) delete process.env.PORT;
      else process.env.PORT = savedPort;
    }
  });

  it("is false on success:false", async () => {
    fakeCli("echo '{\"success\":false,\"error\":\"denied\"}'");
    expect(await connectAuto()).toBe(false);
  });

  it("falls back to the exit code when the output is not JSON", async () => {
    fakeCli("echo connected");
    expect(await connectAuto()).toBe(true);
    fakeCli("echo nope; exit 1");
    expect(await connectAuto()).toBe(false);
  });

  it("is false when the CLI is missing", async () => {
    process.env.PATH = emptyDir;
    expect(await connectAuto()).toBe(false);
  });

  it("is false when the connect outlives its timeout", async () => {
    fakeCli("sleep 5; echo '{\"success\":true}'");
    expect(await connectAuto(20)).toBe(false);
  });
});
