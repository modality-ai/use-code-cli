import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eachCase } from "../../../__tests__/named-cases";
import { scopedEnv } from "../../../testing/scoped-env";
import { sddProjectName } from "../sdd-project-name";

const testEnv = scopedEnv();
const home = realpathSync(mkdtempSync(join(tmpdir(), "use-code-cli-sdd-name-")));
const at = (path: string) => join(home, path);

beforeAll(() => {
  testEnv.set("HOME", home);
  for (const folder of ["git/app/.git", "git/app/src/lib", "git/mono/.git", "git/mono/packages/kit/src", "git/sdd/.git", "git/sdd/app", "notes"]) {
    mkdirSync(at(folder), { recursive: true });
  }
  writeFileSync(at("git/mono/packages/kit/package.json"), "{}");
  writeFileSync(at("package.json"), "{}");
  symlinkSync(at("git"), at("link"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("sddProjectName", () => {
  it("names the nearest package or repo, else the folder itself", () => {
    eachCase<[cwd: string, name: string]>({
      "repo root": ["git/app", "app"],
      "trailing slash": ["git/app/", "app"],
      "folder inside a repo": ["git/app/src/lib", "app"],
      "package in a monorepo": ["git/mono/packages/kit", "kit"],
      "folder inside a package": ["git/mono/packages/kit/src", "kit"],
      "no marker below home": ["notes", "notes"],
      "deleted folder in a repo": ["git/app/gone", "app"],
      "inside the SDD repo": ["git/sdd/app", "app"],
      "inside the SDD repo through a symlink": ["link/sdd/app", "app"],
    }, ([cwd, name]) => expect(sddProjectName("d", at(cwd), at("git/sdd"))).toBe(name));
  });

  it("the encoded dir name is used as it is, and stands in for the filesystem root", () => {
    expect(sddProjectName("-w-app", "-w-app", "/sdd")).toBe("-w-app");
    expect(sddProjectName("-", "/", "/sdd")).toBe("-");
  });
});
