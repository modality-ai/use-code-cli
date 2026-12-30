import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDist, distSteps, swapIn, type BuildStep, type DistFs } from "../build-dist";
import { inTurn } from "../../src/lib/__tests__/named-cases";

/** A throwaway repo root with a working dist/ (the installed CLI's file). */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "build-dist-")));
  mkdirSync(join(root, "dist", "runner"), { recursive: true });
  writeFileSync(join(root, "dist", "runner", "cli.js"), "old cli");
  writeFileSync(join(root, "dist", "stale.js"), "left from an older build");
  return root;
}
const write = (name: string, rel: string, body: string): BuildStep => ({
  name,
  run: async (stage) => {
    mkdirSync(join(stage, rel, ".."), { recursive: true });
    writeFileSync(join(stage, rel), body);
    return 0;
  },
});
const failing = (name: string, code = 2): BuildStep => ({ name, run: async () => code });
const hidden = (root: string) => readdirSync(root).filter((n) => n.startsWith(".build-dist-") || n.startsWith(".dist-old-"));

describe("build-dist: dist/ is replaced only by a build that fully succeeded", () => {
  it("a full success replaces dist/ with the staged output only, also the first time", () => inTurn({
    "success: the new dist/ is the staged output only (no stale files), and no staging dir is left": async () => {
      const root = repo();
      const seen: string[] = [];
      const result = await buildDist(root, [
        { name: "types", run: async (stage) => (seen.push(stage), write("t", "types/index.d.ts", "d").run(stage)) },
        write("cli", "runner/cli.js", "new cli"),
      ]);
      expect(result).toEqual({ ok: true });
      expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("new cli");
      // Not mkdtemp's 0700: other users must be able to run an installed copy.
      expect(statSync(join(root, "dist")).mode & 0o777).toBe(0o755);
      expect(existsSync(join(root, "dist", "types", "index.d.ts"))).toBe(true);
      // Like the old `clean`: nothing from the previous build survives.
      expect(existsSync(join(root, "dist", "stale.js"))).toBe(false);
      // Each step built into the hidden staging dir, never into dist/.
      expect(seen[0]!.startsWith(join(root, ".build-dist-"))).toBe(true);
      expect(hidden(root)).toEqual([]);
    },
    "the first build (no dist/ yet) just moves the staged output in": async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "build-dist-")));
      expect(await buildDist(root, [write("cli", "runner/cli.js", "first")])).toEqual({ ok: true });
      expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("first");
    },
  }));

  it("a step that fails or throws leaves dist/ exactly as it was, with no staging dir", () => inTurn({
    "a failing step leaves dist/ exactly as it was (the installed CLI keeps working) and names the step": async () => {
      const root = repo();
      let ranAfter = false;
      const result = await buildDist(root, [
        write("types", "runner/cli.js", "half-built"),
        failing("build:server", 2),
        { name: "build:cli", run: async () => ((ranAfter = true), 0) },
      ]);
      expect(result).toEqual({ ok: false, step: "build:server", code: 2 });
      expect(ranAfter).toBe(false);
      expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("old cli");
      expect(existsSync(join(root, "dist", "stale.js"))).toBe(true);
      expect(hidden(root)).toEqual([]);
    },
    "a step that throws also leaves dist/ untouched and removes the staging dir": async () => {
      const root = repo();
      await expect(buildDist(root, [{ name: "boom", run: async () => { throw new Error("spawn failed"); } }])).rejects.toThrow("spawn failed");
      expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("old cli");
      expect(hidden(root)).toEqual([]);
    },
  }));

  it("swapIn: if putting the new dir in place fails, the old dist/ is moved back", () => {
    const root = repo();
    const stage = join(root, ".build-dist-x");
    mkdirSync(stage);
    const fs: DistFs = {
      rename: (from, to) => {
        if (from === stage) throw new Error("EXDEV");
        renameSync(from, to);
      },
      remove: () => {},
      exists: (p) => existsSync(p),
    };
    expect(() => swapIn(stage, join(root, "dist"), fs)).toThrow("EXDEV");
    expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("old cli");
    expect(readdirSync(root).filter((n) => n.startsWith(".dist-old-"))).toEqual([]);
  });
});

describe("build-dist with the REAL type-check step, in a temp project (never the real tree)", () => {
  const repoRoot = join(import.meta.dir, "..", "..");
  /** A tiny project with this repo's node_modules (for tsc) and a previous dist/. */
  function project(source: string) {
    const root = repo();
    symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "index.ts"), source);
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ESNext", module: "ESNext", moduleResolution: "bundler", strict: true, declaration: true, emitDeclarationOnly: true, outDir: "./dist", declarationDir: "./dist/types", rootDir: "./src", skipLibCheck: true, types: [] },
      include: ["src/**/*"],
    }));
    return root;
  }
  const typesStep = (root: string) => distSteps(root).find((s) => s.name === "build:types")!;

  it("a type error leaves the previous dist/ intact; a clean check replaces it", () => inTurn({
    "a type error fails build:types and leaves the previous dist/ intact": async () => {
      const root = project(`export const n: number = "not a number";\n`);
      const result = await buildDist(root, [typesStep(root)]);
      expect(result).toEqual({ ok: false, step: "build:types", code: 2 });
      expect(readFileSync(join(root, "dist", "runner", "cli.js"), "utf8")).toBe("old cli");
      expect(existsSync(join(root, "dist", "stale.js"))).toBe(true);
      expect(hidden(root)).toEqual([]);
    },
    "a clean type check replaces dist/ with the new output": async () => {
      const root = project(`export const n: number = 1;\n`);
      expect(await buildDist(root, [typesStep(root)])).toEqual({ ok: true });
      expect(readFileSync(join(root, "dist", "types", "index.d.ts"), "utf8")).toContain("export declare const n: number;");
      expect(existsSync(join(root, "dist", "runner", "cli.js"))).toBe(false);
      expect(hidden(root)).toEqual([]);
    },
  }), 120000);
});
