import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractSkill, installedSkillDir, removeOldSkills, showsOtherExecutable } from "../installed-skill";
import { skillSourceDir } from "../methods-dir";

let dir = "";
let source = "";
let target = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ucc-skill-"));
  source = join(dir, "source");
  target = join(dir, "state", "skill", "build-1");
  mkdirSync(join(source, "references"), { recursive: true });
  writeFileSync(join(source, "SKILL.mdx"), "the skill");
  writeFileSync(join(source, "references", "a.md"), "a reference");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("extractSkill", () => {
  it("copies the whole skill and leaves no temporary folder", () => {
    expect(extractSkill(source, target)).toBe(target);
    expect(readFileSync(join(target, "SKILL.mdx"), "utf8")).toBe("the skill");
    expect(readFileSync(join(target, "references", "a.md"), "utf8")).toBe("a reference");
    expect(readdirSync(join(dir, "state", "skill"))).toEqual(["build-1"]);
  });

  it("keeps a copy that is already there", () => {
    extractSkill(source, target);
    writeFileSync(join(source, "SKILL.mdx"), "changed");
    extractSkill(source, target);
    expect(readFileSync(join(target, "SKILL.mdx"), "utf8")).toBe("the skill");
  });

  it("a copy that fails leaves nothing behind", () => {
    expect(() => extractSkill(join(dir, "missing"), target)).toThrow(/ENOENT/);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(join(dir, "state", "skill"))).toEqual([]);
  });
});

describe("removeOldSkills", () => {
  const builds = () => readdirSync(join(dir, "state", "skill")).sort();
  beforeEach(() => {
    for (const build of ["build-1", "build-2"]) extractSkill(source, join(dir, "state", "skill", build));
  });

  it("keeps only the folder in use", () => {
    removeOldSkills(join(dir, "state", "skill"), target, () => false);
    expect(builds()).toEqual(["build-1"]);
  });

  it("sees other running versions, but not itself, the app's short commands or other programs", () => {
    const exe = "/Applications/use-code-cli.app/Contents/MacOS/use-code-cli";
    expect(showsOtherExecutable(`  10 use-code-cli     ${exe} __server`, 11)).toBe(true);
    const own = [`10 use-code-cli     ${exe} __server`, `12 use-code-cli     ${exe} __app x start`, `13 use-code-cli-app ${exe}-app`, `14 bun              bun ${exe}`];
    expect(showsOtherExecutable(own.join("\n"), 10)).toBe(false);
  });

  it("keeps every folder while another copy of the executable runs", () => {
    removeOldSkills(join(dir, "state", "skill"), target, () => true);
    expect(builds()).toEqual(["build-1", "build-2"]);
  });
});

describe("installedSkillDir", () => {
  it("is the source folder itself when not compiled", () => {
    expect(installedSkillDir()).toBe(skillSourceDir());
  });
});
