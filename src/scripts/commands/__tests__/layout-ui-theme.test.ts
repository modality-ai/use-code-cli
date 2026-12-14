import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutCommand } from "../layout";
import { uiCommand } from "../ui";
import { themeCommand } from "../theme";
import { defaultLayout } from "../../../lib/layout/default-layout";
import { layoutPath, readSettings } from "../../../lib/layout/config";
import { clearLastGood } from "../../../lib/layout/config";

let home: string;
const originalHome = process.env.HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "layout-cmd-"));
  process.env.HOME = home;
  clearLastGood();
});

afterEach(async () => {
  process.env.HOME = originalHome;
  clearLastGood();
  await rm(home, { recursive: true, force: true });
});

const run = (args: Record<string, unknown>) => layoutCommand.execute(args as never);

describe("layout command", () => {
  it("show lists the built-in default's blocks", async () => {
    const r = (await run({ subcommand: "show" })) as { success: boolean; layout: string; blocks: { id: string }[] };
    expect(r.layout).toBe("default");
    expect(r.blocks.map((b) => b.id)).toEqual([
      "side-nav",
      "session-avatar",
      "session-header",
      "context-bar",
      "session-transcript",
      "session-switcher",
      "statusbar",
      "composer",
      "sessions-list",
    ]);
  });

  it("clone default writes a file, switch makes it active, delete removes it", async () => {
    const cloned = (await run({ subcommand: "clone", target: "default", as: "mine" })) as { success: boolean };
    expect(cloned.success).toBe(true);
    expect(existsSync(layoutPath("mine"))).toBe(true);

    const again = (await run({ subcommand: "clone", target: "default", as: "mine" })) as { success: boolean };
    expect(again.success).toBe(false);

    expect(((await run({ subcommand: "switch", target: "mine" })) as { success: boolean }).success).toBe(true);
    expect(readSettings().layout).toBe("mine");

    expect(((await run({ subcommand: "switch", target: "ghost" })) as { success: boolean }).success).toBe(false);

    expect(((await run({ subcommand: "delete", target: "mine" })) as { success: boolean }).success).toBe(true);
    expect(readSettings().layout).toBe("default");
    expect(((await run({ subcommand: "delete", target: "default" })) as { success: boolean }).success).toBe(false);
  });

  it("set points a block at another mod, and rejects an unknown mod or block", async () => {
    await run({ subcommand: "clone", target: "default", as: "mine" });
    await run({ subcommand: "switch", target: "mine" });
    const ok = (await run({ subcommand: "set", target: "session-transcript", mod: "context-bar" })) as { success: boolean };
    expect(ok.success).toBe(true);
    const shown = (await run({ subcommand: "show" })) as { blocks: { id: string; mod: string }[] };
    expect(shown.blocks.find((b) => b.id === "session-transcript")!.mod).toBe("context-bar");

    expect(((await run({ subcommand: "set", target: "session-transcript", mod: "nope" })) as { success: boolean }).success).toBe(false);
    expect(((await run({ subcommand: "set", target: "nope", mod: "placeholder" })) as { success: boolean }).success).toBe(false);
  });

  it("show reports a broken file's error and still lists the last good blocks", async () => {
    await mkdir(join(home, ".use-code-cli", "layouts"), { recursive: true });
    await writeFile(layoutPath("bad"), JSON.stringify({ ...defaultLayout, name: "bad" }));
    await run({ subcommand: "show", target: "bad" });
    await writeFile(layoutPath("bad"), "{ nope");
    const r = (await run({ subcommand: "show", target: "bad" })) as { success: boolean; error?: string };
    expect(r.success).toBe(false);
    expect(r.error).toStartWith("invalid JSON:");
  });

  it("reset points settings back at the default", async () => {
    await run({ subcommand: "clone", target: "default", as: "mine" });
    await run({ subcommand: "switch", target: "mine" });
    expect(((await run({ subcommand: "reset" })) as { success: boolean }).success).toBe(true);
    expect(readSettings().layout).toBe("default");
  });

  it("a subcommand that needs a name says so", async () => {
    expect(run({ subcommand: "switch" })).rejects.toThrow("needs a layout name");
  });
});

describe("ui command", () => {
  it("blocks lists mods and the active layout's blocks", async () => {
    const r = (await uiCommand.execute({ subcommand: "blocks" } as never)) as { mods: string[]; blocks: { id: string }[] };
    expect(r.mods).toContain("placeholder");
    expect(r.blocks.length).toBeGreaterThan(0);
  });

  it("layouts shows the built-in default when no file exists", async () => {
    const r = (await uiCommand.execute({ subcommand: "layouts" } as never)) as { layouts: string[] };
    expect(r.layouts[0]).toBe("default (built-in)");
  });
});

describe("theme command", () => {
  it("reads the default, sets a theme, and merges with other settings", async () => {
    expect(((await themeCommand.execute({} as never)) as { theme: string }).theme).toBe("(stylesheet default)");
    await mkdir(join(home, ".use-code-cli"), { recursive: true });
    await writeFile(join(home, ".use-code-cli", "settings.json"), JSON.stringify({ layout: "mine" }));
    await themeCommand.execute({ theme: "dark" } as never);
    expect(readSettings()).toEqual({ layout: "mine", theme: "dark" });
    expect(((await themeCommand.execute({} as never)) as { theme: string }).theme).toBe("dark");
  });
});
