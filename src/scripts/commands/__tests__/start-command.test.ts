import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { bunMockModule } from "modality-bun-kit";
import { keepEnv } from "../../../lib/testing/keep-env";

// S6: these are deleted outright in tests (not restored); the values they had
// (normally unset) come back after this file, also on a machine where they are set.
keepEnv("PORT", "HOST");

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

beforeEach(() => {
  calls.length = 0;
  child = new EventEmitter();
});

afterAll(() => {
  resetSpawn();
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

  it("honours --port and --host flags over env", async () => {
    process.env.PORT = "9999";
    process.env.HOST = "0.0.0.0";
    try {
      const promise = run({ port: 8080, host: "localhost" });
      child.emit("exit", 0);
      await promise;
      expect(calls[0]!.opts.env).toMatchObject({ PORT: "8080", HOST: "localhost" });
    } finally {
      delete process.env.PORT;
      delete process.env.HOST;
    }
  });

  it("falls back to PORT/HOST env", async () => {
    process.env.PORT = "9999";
    process.env.HOST = "0.0.0.0";
    try {
      const promise = run({});
      child.emit("exit", 0);
      await promise;
      expect(calls[0]!.opts.env).toMatchObject({ PORT: "9999", HOST: "0.0.0.0" });
    } finally {
      delete process.env.PORT;
      delete process.env.HOST;
    }
  });

  it("passes HTTPS=1 when --https is set", async () => {
    const promise = run({ https: true });
    child.emit("exit", 0);
    await promise;
    expect(calls[0]!.opts.env).toMatchObject({ HTTPS: "1" });
  });

  it("passes HTTPS=0 when --https is explicitly false", async () => {
    const promise = run({ https: false });
    child.emit("exit", 0);
    await promise;
    expect(calls[0]!.opts.env).toMatchObject({ HTTPS: "0" });
  });

  it("rejects when the child fails to spawn", async () => {
    const promise = run({});
    child.emit("error", new Error("spawn failed"));
    await expect(promise).rejects.toThrow("spawn failed");
  });
});
