import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv("PORT", "HOST");

// S6: these are deleted outright in tests (not restored); the values they had
// (normally unset) come back after this file, also on a machine where they are set.


interface SpawnCall {
  cmd: string;
  args: string[];
  opts: Record<string, unknown>;
}

const calls: SpawnCall[] = [];
let child: EventEmitter;

const resetSpawn = await bunMockModule(
  "node:child_process",
  () => ({
    spawn: (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return child;
    },
  }),
  import.meta.dir,
);

const { startCommand } = await import("../start");

// REASON: The default port comes from ~/.use-code-cli/config.json, so the tests use an empty home folder.
const home = mkdtempSync(join(tmpdir(), "ucc-start-"));

beforeEach(() => {
  testEnv.set("HOME", home);
  calls.length = 0;
  child = new EventEmitter();
});

afterAll(() => {
  resetSpawn();
  rmSync(home, { recursive: true, force: true });
});

function run(args: Record<string, unknown>) {
  return (startCommand.execute as any)(args);
}

describe("start command", () => {
  it("spawns the server with default port and host", async () => {
    const promise = run({});
    child.emit("exit", 0);
    await promise;
    expect(calls.length).toBe(1);
    expect(calls[0]!.opts.env).toMatchObject({ PORT: "3000", HOST: "127.0.0.1" });
    expect(calls[0]!.opts.stdio).toBe("inherit");
    expect(calls[0]!.cmd).toBe(process.execPath);
    expect(calls[0]!.args[0]).toMatch(/server\.(js|ts)$/);
  });

  it("PORT and HOST come from the flags, then the environment", async () => {
    await named("honours --port and --host flags over env", async () => {
      testEnv.set("PORT", "9999");
      testEnv.set("HOST", "0.0.0.0");
      try {
        const promise = run({ port: 8080, host: "localhost" });
        child.emit("exit", 0);
        await promise;
        expect(calls[0]!.opts.env).toMatchObject({ PORT: "8080", HOST: "localhost" });
      } finally {
        testEnv.unset("PORT");
        testEnv.unset("HOST");
      }
    });
    calls.length = 0; child = new EventEmitter();
    await named("falls back to PORT/HOST env", async () => {
      testEnv.set("PORT", "9999");
      testEnv.set("HOST", "0.0.0.0");
      try {
        const promise = run({});
        child.emit("exit", 0);
        await promise;
        expect(calls[0]!.opts.env).toMatchObject({ PORT: "9999", HOST: "0.0.0.0" });
      } finally {
        testEnv.unset("PORT");
        testEnv.unset("HOST");
      }
    });
  });

  it("--https sets HTTPS to 1, and an explicit false to 0", async () => {
    await named("passes HTTPS=1 when --https is set", async () => {
      const promise = run({ https: true });
      child.emit("exit", 0);
      await promise;
      expect(calls[0]!.opts.env).toMatchObject({ HTTPS: "1" });
    });
    calls.length = 0; child = new EventEmitter();
    await named("passes HTTPS=0 when --https is explicitly false", async () => {
      const promise = run({ https: false });
      child.emit("exit", 0);
      await promise;
      expect(calls[0]!.opts.env).toMatchObject({ HTTPS: "0" });
    });
  });

  it("rejects when the child fails to spawn", async () => {
    const promise = run({});
    child.emit("error", new Error("spawn failed"));
    await expect(promise).rejects.toThrow("spawn failed");
  });
});
