import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectConfig, getProjectPo, getProjectSddDir, getProjectSettings, setProjectConfigAsync } from "../project-store";
import { setUserConfigAsync } from "../user-config-store";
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

  it("po and sddDir follow the same stored-or-default rule", () => inTurn({
    "unset and blank both use the default": async () => {
      const defaults = {
        po: { raw: "", effective: "po-c", isDefault: true },
        sddDir: { raw: "", effective: "/c/.sdd", isDefault: true, source: "default" as const },
      };
      expect(getProjectSettings("d", "/c")).toEqual(defaults);
      await setProjectConfigAsync("d", { po: " ", sddDir: " " });
      expect(getProjectSettings("d", "/c")).toEqual(defaults);
      expect(getProjectPo("d", "/c")).toBe("po-c");
    },
    "stored values win": async () => {
      await setProjectConfigAsync("d", { po: "po-x", sddDir: "specs" });
      expect(getProjectSettings("d", "/c")).toEqual({
        po: { raw: "po-x", effective: "po-x", isDefault: false },
        sddDir: { raw: "specs", effective: "/c/specs", isDefault: false, source: "project" },
      });
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("an unset sddDir uses the machine-wide sddDir plus the project folder name", () => inTurn({
    "~ and a trailing slash are handled": async () => {
      await setUserConfigAsync("sddDir", "~/workspace/sdd/");
      expect(getProjectSettings("d", "/Users/x/workspace/my-project").sddDir).toEqual({
        raw: "", effective: join(home, "workspace/sdd/my-project"), isDefault: true, source: "user-config",
      });
      expect(getProjectSddDir("d", "/Users/x/workspace/my-project/")).toBe(join(home, "workspace/sdd/my-project"));
    },
    "the project's own value wins, relative to cwd": async () => {
      await setUserConfigAsync("sddDir", "/sdd");
      await setProjectConfigAsync("d", { sddDir: "docs/specs" });
      expect(getProjectSettings("d", "/w/app").sddDir).toEqual({
        raw: "docs/specs", effective: "/w/app/docs/specs", isDefault: false, source: "project",
      });
    },
    "a blank project value still uses it": async () => {
      await setUserConfigAsync("sddDir", "/sdd");
      await setProjectConfigAsync("d", { sddDir: " " });
      expect(getProjectSddDir("d", "/w/app")).toBe("/sdd/app");
    },
    "a relative machine-wide value starts at the home folder": async () => {
      await setUserConfigAsync("sddDir", "specs");
      expect(getProjectSddDir("d", "/w/app")).toBe(join(home, "specs/app"));
    },
    "a blank machine-wide value is unset": async () => {
      await setUserConfigAsync("sddDir", " ");
      expect(getProjectSddDir("d", "/w/app")).toBe("/w/app/.sdd");
    },
    "a cwd with no base name uses the encoded dir name": async () => {
      await setUserConfigAsync("sddDir", "/sdd");
      expect(getProjectSddDir("-", "/")).toBe("/sdd/-");
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("the SDD dir defaults to <cwd>/.sdd and resolves a stored value against cwd", () => inTurn({
    "unset falls back to <cwd>/.sdd": () => {
      expect(getProjectSddDir("d", "/c")).toBe("/c/.sdd");
    },
    "an empty string falls back to <cwd>/.sdd": async () => {
      await setProjectConfigAsync("d", { sddDir: "" });
      expect(getProjectSddDir("d", "/c")).toBe("/c/.sdd");
    },
    "a relative value resolves against cwd": async () => {
      await setProjectConfigAsync("d", { sddDir: "docs/specs" });
      expect(getProjectSddDir("d", "/c")).toBe("/c/docs/specs");
    },
    "an absolute value is unchanged": async () => {
      await setProjectConfigAsync("d", { sddDir: "/other/specs" });
      expect(getProjectSddDir("d", "/c")).toBe("/other/specs");
    },
    "getProjectConfig round-trips the stored value unresolved": async () => {
      await setProjectConfigAsync("d", { po: "po-x", sddDir: "docs/specs" });
      expect(getProjectConfig("d")).toEqual({ po: "po-x", sddDir: "docs/specs" });
    },
  }, async () => { await tearDown(); await setUp(); }));
});
