import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectConfig, setProjectConfigAsync } from "../project-store";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv();

let home: string;
let originalHome: string | undefined;

const setUp = () => {
  originalHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  testEnv.set("HOME", home);
};
beforeEach(setUp);

const tearDown = () => {
  testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
};
afterEach(tearDown);

describe("project store config", () => {
  it("a project config round-trips, and is {} when missing", () => inTurn({
    "getProjectConfig returns {} when missing": () => {
      expect(getProjectConfig("nope")).toEqual({});
    },
    "setProjectConfigAsync then getProjectConfig round trips": async () => {
      await setProjectConfigAsync("d", { dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1 });
      expect(getProjectConfig("d")).toEqual({ dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1 });
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("a write overwrites the entry but keeps the fields it leaves out", () => inTurn({
    "setProjectConfigAsync overwrites the entry": async () => {
      await setProjectConfigAsync("d", { dir: "d", cwd: "/c", po: "first" });
      await setProjectConfigAsync("d", { dir: "d", cwd: "/c", po: "second" });
      expect(getProjectConfig("d").po).toBe("second");
    },
    "setProjectConfigAsync preserves fields omitted from a partial config": async () => {
      await setProjectConfigAsync("d", { dir: "d", cwd: "/c", po: "po-x", agentBin: "/bin/claude" });
      await setProjectConfigAsync("d", { po: "po-y" });
      expect(getProjectConfig("d")).toEqual({ dir: "d", cwd: "/c", po: "po-y", agentBin: "/bin/claude" });
    },
  }, async () => { await tearDown(); await setUp(); }));
});
