import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAuto, runCdpCli } from "../cdp-cli";

// A fake use-cdp-cli on a temp PATH: the real CLI (and the real browser) is never touched.
let savedPath: string | undefined;
let binDir: string;
function fakeCli(script: string) {
  const file = join(binDir, "use-cdp-cli");
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  savedPath = process.env.PATH;
  binDir = mkdtempSync(join(tmpdir(), "cdp-cli-"));
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
});
afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(binDir, { recursive: true, force: true });
});

describe("runCdpCli", () => {
  it("passes the args, appends --json and collects stdout, stderr and the exit code", async () => {
    fakeCli('echo "$@"; echo oops >&2; exit 3');
    expect(await runCdpCli(["tab"])).toEqual({ stdout: "tab --json\n", stderr: "oops\n", exitCode: 3 });
  });

  it("throws when the binary is not on PATH", async () => {
    process.env.PATH = binDir; // empty dir
    await expect(runCdpCli(["tab"])).rejects.toThrow();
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
    process.env.PATH = binDir;
    expect(await connectAuto()).toBe(false);
  });

  it("is false when the connect outlives its timeout", async () => {
    fakeCli("sleep 5; echo '{\"success\":true}'");
    expect(await connectAuto(100)).toBe(false);
  });
});
