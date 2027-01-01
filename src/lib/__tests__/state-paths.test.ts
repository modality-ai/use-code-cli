import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { claudeDir, DEFAULT_UPLOADS_DIR, homeDir, resolvePath, useCodeCliDir } from "../state-paths";
import { uploadsDir } from "../uploads";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

const saved = {
  HOME: process.env.HOME,
  NODE_ENV: process.env.NODE_ENV,
  USE_CODE_CLI_UPLOADS_DIR: process.env.USE_CODE_CLI_UPLOADS_DIR,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
};

function restore(name: keyof typeof saved): void {
  if (saved[name] === undefined) testEnv.unset(name);
  else testEnv.set(name, saved[name]);
}

afterEach(() => {
  restore("HOME");
  restore("NODE_ENV");
  restore("USE_CODE_CLI_UPLOADS_DIR");
  restore("CLAUDE_CONFIG_DIR");
});

describe("resolvePath", () => {
  it("expands a leading ~ in any segment and resolves the rest as node does", () => {
    testEnv.set("HOME", "/tmp/chosen-home");
    expect(resolvePath("~")).toBe("/tmp/chosen-home");
    expect(resolvePath("~/a/../b/")).toBe("/tmp/chosen-home/b");
    expect(resolvePath("/repo", "~/specs")).toBe("/tmp/chosen-home/specs");
    expect(resolvePath("/repo", "docs/specs")).toBe("/repo/docs/specs");
    expect(resolvePath("/repo", "~bob/specs")).toBe("/repo/~bob/specs");
    expect(resolvePath("a~/b")).toBe(join(process.cwd(), "a~/b"));
  });

  it("applies to the uploads dir variable", () => {
    testEnv.set("HOME", "/tmp/chosen-home");
    testEnv.set("USE_CODE_CLI_UPLOADS_DIR", "~/shots");
    expect(uploadsDir()).toBe("/tmp/chosen-home/shots");
  });
});

describe("test home isolation", () => {
  const realHome = userInfo().homedir;

  it("never resolves the real home under bun test", () => {
    testEnv.set("HOME", realHome);
    testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
    const home = homeDir();
    expect(home).not.toBe(realHome);
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(process.env.HOME).toBe(home);
    expect(uploadsDir()).toBe(join(home, ".use-code-cli", "uploads"));
  });

  it("reuses one temp home for the whole process", () => {
    testEnv.set("HOME", realHome);
    const first = homeDir();
    testEnv.set("HOME", realHome);
    expect(homeDir()).toBe(first);
  });

  it("isolates an unset HOME too", () => {
    testEnv.unset("HOME");
    expect(homeDir()).not.toBe(realHome);
  });

  it("keeps a HOME a test chose", () => {
    testEnv.set("HOME", "/tmp/chosen-home");
    expect(useCodeCliDir()).toBe("/tmp/chosen-home/.use-code-cli");
  });

  it("isolates uploads even when a test chose its own HOME", () => {
    testEnv.set("HOME", "/tmp/chosen-home");
    testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
    expect(uploadsDir().startsWith(tmpdir())).toBe(true);
    expect(process.env.HOME).toBe("/tmp/chosen-home");
  });

  it("never resolves the live uploads dir, however the variable names it", () => {
    for (const live of [undefined, "", DEFAULT_UPLOADS_DIR, `${DEFAULT_UPLOADS_DIR}/`, `/private${DEFAULT_UPLOADS_DIR}`]) {
      testEnv.set("HOME", "/tmp/chosen-home");
      testEnv.set("USE_CODE_CLI_UPLOADS_DIR", live);
      expect(uploadsDir()).toContain("use-code-cli-test-home-");
      expect(process.env.USE_CODE_CLI_UPLOADS_DIR).toBe(uploadsDir());
    }
  });

  it("keeps an uploads dir a test chose", () => {
    const dir = join(tmpdir(), "chosen-uploads");
    testEnv.set("USE_CODE_CLI_UPLOADS_DIR", dir);
    expect(uploadsDir()).toBe(dir);
  });

  it("drops a CLAUDE_CONFIG_DIR outside the temp dirs", () => {
    for (const dir of [join(realHome, ".claude"), "/Volumes/disk/claude"]) {
      testEnv.set("CLAUDE_CONFIG_DIR", dir);
      expect(claudeDir()).toBe(join(homeDir(), ".claude"));
    }
  });

  it("keeps a CLAUDE_CONFIG_DIR a test made", () => {
    const dir = join(tmpdir(), "chosen-claude");
    testEnv.set("CLAUDE_CONFIG_DIR", dir);
    expect(claudeDir()).toBe(dir);
  });

  it("leaves the real home alone outside tests", () => {
    testEnv.set("NODE_ENV", "production");
    testEnv.set("HOME", realHome);
    expect(homeDir()).toBe(realHome);
  });
});
