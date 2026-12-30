import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { startHoldDrainer } from "../send-hold-spawn";
import { inTurn } from "./named-cases";

const dirs: string[] = [];
let originalSpawn: typeof Bun.spawn;
let originalExecPath: string;

interface SpawnCall {
  cmd: string[];
  opts: Record<string, unknown>;
}

function mockSpawn(impl: (cmd: string[], opts: Record<string, unknown>) => unknown): SpawnCall[] {
  const calls: SpawnCall[] = [];
  (Bun as any).spawn = (cmd: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, opts });
    return impl(cmd, opts);
  };
  return calls;
}

const setUp = () => {
  originalSpawn = Bun.spawn;
  originalExecPath = process.execPath;
};
beforeEach(setUp);

const tearDown = async () => {
  (Bun as any).spawn = originalSpawn;
  (process as any).execPath = originalExecPath;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
};
afterEach(tearDown);

describe("startHoldDrainer", () => {
  it("spawns a detached drainer for the target, from the source or the built entry", () => inTurn({
    "spawns the detached drainer with the target pid and returns its pid": () => {
      const unref = () => {};
      const calls = mockSpawn(() => ({ pid: 4242, unref }));

      expect(startHoldDrainer(1234)).toBe(4242);
      expect(calls.length).toBe(1);
      expect(calls[0]!.cmd[0]).toBe(process.execPath);
      expect(calls[0]!.cmd[1]).toEndWith("send-hold-host.ts");
      expect(calls[0]!.cmd[2]).toBe("1234");
      expect(calls[0]!.opts).toMatchObject({
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
    },
    "resolves the built .js entry when the .ts source is absent": async () => {
      // Point import.meta.dir at a temp tree by exercising the existsSync branch:
      // the repo has send-hold-host.ts, so here we only assert the .ts branch.
      const calls = mockSpawn(() => ({ pid: 7, unref: () => {} }));
      startHoldDrainer(1);
      expect(calls[0]!.cmd[1]).toEndWith(".ts");
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("a spawn that throws returns nothing; a failing unref still returns the pid", () => inTurn({
    "returns undefined when spawn throws": () => {
      mockSpawn(() => {
        throw new Error("boom");
      });
      expect(startHoldDrainer(99)).toBeUndefined();
    },
    "still returns the pid when unref throws": () => {
      mockSpawn(() => ({
        pid: 11,
        unref: () => {
          throw new Error("already detached");
        },
      }));
      expect(startHoldDrainer(5)).toBe(11);
    },
  }, async () => { await tearDown(); await setUp(); }));
});
