import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopedEnv } from "../../lib/testing/scoped-env";
import { writeTunnelIntent } from "../../lib/tunnel-intent";
import { nextRun, discoverTaskModules, runTaskIfPrimary } from "../scheduler";
import { inTurn } from "../../lib/__tests__/named-cases";

const testEnv = scopedEnv();
const home = mkdtempSync(join(tmpdir(), "ucc-scheduler-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("scheduled work with two servers", () => {
  it("only the primary server runs a task; the other one takes over when that server ends", async () => {
    testEnv.set("HOME", home);
    // INFO: A process whose command line looks like a server.
    const server = Bun.spawn(["/bin/bash", "-c", "sleep 60; :", "runner/server.ts"]);
    writeTunnelIntent(join(home, ".use-code-cli"), { pid: server.pid, supervisor: "x", connectorPid: null, stopped: false });
    const calls: string[] = [];
    const task = { name: "t", run: () => void calls.push("run"), standDown: () => void calls.push("stand down") };
    try {
      await runTaskIfPrimary(task);
      expect(calls).toEqual(["stand down"]);
    } finally {
      server.kill();
      await server.exited;
    }
    await runTaskIfPrimary(task);
    expect(calls).toEqual(["stand down", "run"]);
  });
});

describe("scheduler nextRun", () => {
  it("nextRun: a future date for a valid cron, null for an invalid one", () => inTurn({
    "returns a future date for a valid cron": () => {
      const d = nextRun("* * * * *");
      expect(d).toBeInstanceOf(Date);
      expect(d!.getTime()).toBeGreaterThan(Date.now() - 1000);
    },
    "returns null for invalid cron": () => {
      expect(nextRun("not a cron")).toBeNull();
    },
  }));
});

describe("scheduler discoverTaskModules", () => {
  it("returns an array of .ts paths", () => {
    const files = discoverTaskModules();
    expect(Array.isArray(files)).toBe(true);
  });
});
