import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDP_ABORTED_STDERR, connectAuto, runCdpCli } from "../cdp-cli";
import { processFacts } from "../process-info";
import { named } from "./named-cases";
import { until } from "./until";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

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
  testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
  testEnv.set("FAKE_CDP_CLI_SCRIPT", scriptFile);
});
afterEach(() => {
  testEnv.set("PATH", savedPath);
  if (savedScript === undefined) testEnv.unset("FAKE_CDP_CLI_SCRIPT");
  else testEnv.set("FAKE_CDP_CLI_SCRIPT", savedScript);
});

describe("runCdpCli", () => {
  it("passes the args, appends --json and collects the output, with or without a signal", async () => {
    await named("passes the args, appends --json and collects stdout, stderr and the exit code", async () => {
      fakeCli('echo "$@"; echo oops >&2; exit 3');
      expect(await runCdpCli(["tab"])).toEqual({ stdout: "tab --json\n", stderr: "oops\n", exitCode: 3 });
    });
    await named("S3d: a signal that never aborts changes nothing", async () => {
      fakeCli('echo "$@"');
      expect(await runCdpCli(["tab"], { signal: new AbortController().signal })).toEqual({ stdout: "tab --json\n", stderr: "", exitCode: 0 });
    });
  });

  it("throws when the binary is not on PATH", async () => {
    testEnv.set("PATH", emptyDir);
    await expect(runCdpCli(["tab"])).rejects.toThrow();
  });

  it("S3d: an already-aborted signal never spawns the CLI", async () => {
    const spawn = spyOn(Bun, "spawn");
    try {
      const ac = new AbortController();
      ac.abort();
      expect(await runCdpCli(["tab"], { signal: ac.signal })).toEqual({ stdout: "", stderr: CDP_ABORTED_STDERR, exitCode: null });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });

  it("S3d: an abort mid-run kills the CLI and resolves at once as aborted", async () => {
    const marker = join(tmpDir, "finished");
    const pidFile = join(tmpDir, "pid");
    fakeCli(`echo $$ > ${pidFile}; sleep 2; touch ${marker}; echo '{"success":true}'`);
    const ac = new AbortController();
    const run = runCdpCli(["eval", "x"], { signal: ac.signal });
    const pid = () => Number(existsSync(pidFile) && readFileSync(pidFile, "utf8"));
    await until(() => expect(pid()).toBeGreaterThan(0));
    const started = Date.now();
    ac.abort();
    expect(await run).toEqual({ stdout: "", stderr: CDP_ABORTED_STDERR, exitCode: null });
    expect(Date.now() - started).toBeLessThan(1500);
    // It is gone, so it never reaches its later step.
    await until(() => expect(processFacts(pid())).toBeUndefined());
    expect(existsSync(marker)).toBe(false);
  });
});

describe("connectAuto", () => {
  it("runs connect (no --auto) and is true only when it reports success in time", async () => {
    await named("runs connect (no --auto) and is true on success:true", async () => {
      fakeCli('[ "$*" = "connect --json" ] && echo \'{"success":true}\'');
      expect(await connectAuto()).toBe(true);
    });
    testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
    await named("is false on success:false", async () => {
      fakeCli("echo '{\"success\":false,\"error\":\"denied\"}'");
      expect(await connectAuto()).toBe(false);
    });
    testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
    await named("falls back to the exit code when the output is not JSON", async () => {
      fakeCli("echo connected");
      expect(await connectAuto()).toBe(true);
      fakeCli("echo nope; exit 1");
      expect(await connectAuto()).toBe(false);
    });
    testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
    await named("is false when the CLI is missing", async () => {
      testEnv.set("PATH", emptyDir);
      expect(await connectAuto()).toBe(false);
    });
    testEnv.set("PATH", `${binDir}:/usr/bin:/bin`);
    await named("is false when the connect outlives its timeout", async () => {
      fakeCli("sleep 5; echo '{\"success\":true}'");
      expect(await connectAuto(20)).toBe(false);
    });
  });

  it("does not leak this server's PORT into the CLI (PORT is the browser's CDP port there)", async () => {
    const savedPort = process.env.PORT;
    testEnv.set("PORT", "3000");
    try {
      fakeCli('[ "$*" = "connect --json" ] && [ -z "$PORT" ] && echo \'{"success":true}\'');
      expect(await connectAuto()).toBe(true);
    } finally {
      if (savedPort === undefined) testEnv.unset("PORT");
      else testEnv.set("PORT", savedPort);
    }
  });
});
