import { beforeEach, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scopedEnv } from "../../../lib/testing/scoped-env";
import { methodsCommand } from "../methods";

const testEnv = scopedEnv();
const SRC_DIR = join(import.meta.dir, "../../..");

let home: string;
let link: string;

const run = (args: Record<string, boolean>) => methodsCommand.execute(args) as Promise<{ success: boolean; message: string }>;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "use-code-cli-methods-cmd-")));
  testEnv.set("HOME", home);
  link = join(home, ".use-code-cli/methods/use-code-cli/skills/use-code-cli");
});

afterEach(() => {
  testEnv.restore();
  rmSync(home, { recursive: true, force: true });
});

describe("methods", () => {
  it("creates nothing without --init", async () => {
    expect((await run({})).success).toBe(false);
    expect(existsSync(join(home, ".use-code-cli/methods"))).toBe(false);
  });

  it("--init links the package's skill source, and a second run changes nothing", async () => {
    expect((await run({ init: true })).success).toBe(true);
    expect(readlinkSync(link)).toBe(SRC_DIR);
    expect(readFileSync(join(link, "SKILL.mdx"), "utf8")).toContain("*use-code-cli");

    const again = await run({ init: true });
    expect(again.success).toBe(true);
    expect(again.message).toContain("nothing changed");
  });

  it("a bare `skill` prints the package's skill after --init", async () => {
    await run({ init: true });
    // REASON: The CLI config reads HOME when it loads, so only a new process sees the temp home.
    const cli = Bun.spawnSync([process.execPath, join(SRC_DIR, "runner/cli.ts"), "skill"], { env: { ...process.env, HOME: home } });
    expect(cli.stdout.toString()).toContain("use-code-cli EXECUTED!");
  });

  it("--init repairs a dangling link", async () => {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(home, "gone"), link);
    expect((await run({ init: true })).success).toBe(true);
    expect(readlinkSync(link)).toBe(SRC_DIR);
  });

  it("--init refuses to replace a real folder", async () => {
    mkdirSync(join(link, "mine"), { recursive: true });
    expect((await run({ init: true })).success).toBe(false);
    expect(existsSync(join(link, "mine"))).toBe(true);
  });
});
