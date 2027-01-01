import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { appRoot, clientDistFile, codeRoot, isCompiled } from "../app-root";

const REPO = join(import.meta.dir, "..", "..", "..");
describe("app-root", () => {
  it("in a repo: the package root, and the src/ folder that is running", () => {
    expect(isCompiled()).toBe(false);
    expect(appRoot()).toBe(REPO);
    expect(codeRoot()).toBe(join(REPO, "src"));
    expect(existsSync(join(appRoot(), "DESIGN.md"))).toBe(true);
    expect(clientDistFile("manifest.json")).toBe(join(REPO, "public", "dist", "manifest.json"));
  });

  it("in the executable: the embedded root, with the modules below dist/", () => {
    expect(appRoot(true)).toBe("/$bunfs/root");
    expect(codeRoot(true)).toBe("/$bunfs/root/dist");
  });
});
