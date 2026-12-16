import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { useTempHome } from "../../../lib/__tests__/session-fixture";
import { run } from "../hold-prune";

const home = useTempHome("hold-prune-");

describe("hold-prune scheduler tick", () => {
  const targetDir = (pid: number) => join(home(), ".use-code-cli", "hold", String(pid));

  it("removes the directories of dead pids and keeps live ones", async () => {
    const dead = 99_999_997; // above any pid_max: never a live process
    const live = process.pid;
    mkdirSync(join(targetDir(dead), "claimed"), { recursive: true });
    mkdirSync(targetDir(live), { recursive: true });
    await run();
    expect(existsSync(targetDir(dead))).toBe(false);
    expect(existsSync(targetDir(live))).toBe(true);
  });

  it("is a no-op when there is no hold directory", async () => {
    await run();
    expect(existsSync(join(home(), ".use-code-cli", "hold"))).toBe(false);
  });

  it("never throws when pruning fails", async () => {
    await run({ pruneDeadTargets: async () => { throw new Error("disk gone"); } });
  });
});
