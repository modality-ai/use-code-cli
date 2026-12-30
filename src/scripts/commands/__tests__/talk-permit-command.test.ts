import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { talkPermitCommand } from "../talk-permit";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const dirs: string[] = [];
const originalEnv = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
};
const originalCwd = process.cwd();

async function setup(): Promise<{ home: string; cwd: string; settings: string }> {
  const root = await mkdtemp(join(tmpdir(), "talk-permit-"));
  dirs.push(root);
  const home = join(root, "home");
  const cwd = join(root, "repo");
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(cwd, ".claude"), { recursive: true });
  testEnv.set("HOME", home);
  testEnv.unset("CLAUDE_CONFIG_DIR");
  process.chdir(cwd);
  return { home, cwd, settings: join(home, ".claude", "settings.json") };
}

function run(args: Record<string, unknown>) {
  return (talkPermitCommand.execute as any)(args);
}

afterEach(async () => {
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) testEnv.unset(key);
    else testEnv.set(key, value);
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("talk-permit command", () => {
  it("shows the effective gate when no value is given", async () => {
    await setup();
    const result = await run({});
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ setting: "crossSessionInbound", value: null, user: null });
    expect(result.message).toContain("crossSessionInbound: unset");
  });

  it("sets, overwrites and unsets only its own key in the user settings", async () => {
    await named("sets the value in the user settings file", async () => {
      const { settings } = await setup();
      const result = await run({ value: "hold" });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ previous: null, value: "hold", effective: "hold" });
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ crossSessionInbound: "hold" });
      expect(result.message).toContain('set to "hold"');
    });
    await named("reports the previous value when overwriting", async () => {
      const { settings } = await setup();
      await writeFile(settings, JSON.stringify({ crossSessionInbound: "accept" }));
      const result = await run({ value: "refuse" });
      expect(result.data).toMatchObject({ previous: "accept", value: "refuse" });
    });
    await named("unsets the value", async () => {
      const { settings } = await setup();
      await writeFile(settings, JSON.stringify({ crossSessionInbound: "hold", other: true }));
      const result = await run({ value: "unset" });
      expect(result.data).toMatchObject({ previous: "hold", value: null });
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ other: true });
      expect(result.message).toContain("removed");
    });
    await named("preserves unrelated settings keys", async () => {
      const { settings } = await setup();
      await writeFile(settings, JSON.stringify({ other: 1 }));
      await run({ value: "accept" });
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ other: 1, crossSessionInbound: "accept" });
    });
  });

  it("fails when the settings file is not a JSON object", async () => {
    const { settings } = await setup();
    await writeFile(settings, JSON.stringify([1, 2]));
    const result = await run({ value: "hold" });
    expect(result).toMatchObject({ success: false });
    expect(result.message).toContain("Cannot read settings");
  });

  it("shows a note when a repository setting overrides the user value", async () => {
    const { cwd } = await setup();
    await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({ crossSessionInbound: "refuse" }));
    const result = await run({ value: "accept" });
    expect(result.data).toMatchObject({ effective: "refuse", decidedBy: "project" });
    expect(result.message).toContain("crossSessionInbound: refuse");
  });
});
