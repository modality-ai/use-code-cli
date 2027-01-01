import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCliLink, planCliLink } from "../cli-link";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();
const parent = mkdtempSync(join(tmpdir(), "ucc-cli-link-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

const program = "/Applications/use-code-cli.app/Contents/MacOS/use-code-cli";
let bin = "";
let link = "";
beforeEach(() => {
  const home = mkdtempSync(join(parent, "home-"));
  testEnv.set("HOME", home);
  bin = join(home, "bin");
  link = join(bin, "use-code-cli");
  mkdirSync(bin);
});
const options = (path = bin) => ({ program, path, folders: [bin] });

describe("the command line tool", () => {
  it("is a new link in a folder on PATH, and a second install changes nothing", () => {
    expect(planCliLink(options())).toMatchObject({ kind: "create", link });
    expect(existsSync(link)).toBe(false);
    expect(installCliLink(options()).kind).toBe("installed");
    expect(readlinkSync(link)).toBe(program);
    expect(installCliLink(options()).kind).toBe("installed");
    expect(readdirSync(bin)).toEqual(["use-code-cli"]);
  });

  it("replaces an old link only after the user saw its target, and keeps that program", () => {
    const old = join(bin, "old-program");
    writeFileSync(old, "old");
    symlinkSync("old-program", link);
    const plan = planCliLink(options());
    expect(plan).toMatchObject({ kind: "replace", current: old });
    expect(plan.message).toContain(old);
    expect(() => installCliLink(options())).toThrow("changed in the meantime");
    expect(readlinkSync(link)).toBe("old-program");
    expect(installCliLink(options(), old).kind).toBe("installed");
    expect(readFileSync(old, "utf8")).toBe("old");
  });

  it("finds an old link anywhere on PATH, also when its target is gone", () => {
    const first = join(bin, "first");
    mkdirSync(first);
    symlinkSync("/gone/use-code-cli", join(first, "use-code-cli"));
    expect(planCliLink(options(`${first}:${bin}`))).toMatchObject({ kind: "replace", link: join(first, "use-code-cli"), current: "/gone/use-code-cli" });
  });

  it("leaves a real file and a folder without write access alone", () => {
    writeFileSync(link, "a script");
    expect(installCliLink(options())).toMatchObject({ kind: "blocked" });
    expect(readFileSync(link, "utf8")).toBe("a script");
    rmSync(link);
    chmodSync(bin, 0o555);
    const plan = installCliLink(options());
    chmodSync(bin, 0o755);
    expect(plan.kind).toBe("blocked");
    expect(plan.message).toContain(`You cannot write in ${bin}`);
  });

  it("says how to add the folder when the terminal does not look there", () => {
    expect(planCliLink(options("/usr/bin")).message).toContain(`export PATH="${bin}:$PATH"`);
    expect(planCliLink(options()).message).not.toContain("export PATH");
  });

  it("asks to move an app that macOS runs from a temporary folder", () => {
    expect(planCliLink({ ...options(), program: "/private/var/folders/x/AppTranslocation/y/a.app/Contents/MacOS/use-code-cli" }).kind).toBe("blocked");
  });
});
