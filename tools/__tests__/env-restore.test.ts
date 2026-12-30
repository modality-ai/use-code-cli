import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

// Every test file runs in one process, so a key a test leaves changed breaks the
// files after it. Test files and fixtures therefore never write process.env
// themselves: they go through scopedEnv()/createEnv() (src/lib/testing/scoped-env.ts),
// which puts every key back. Bun has no per-file hook without a preload, so the
// rule is checked on source.

const DIRECT_WRITE =
  /process\.env(?:\.\w+|\[[^\]]+\])\s*(?:\?\?|\|\||&&)?=(?!=)|delete\s+process\.env|Object\.assign\(\s*process\.env|process\.env\s*=(?!=)/;

/** The lines of `source` that write process.env directly. */
function directWrites(source: string): string[] {
  return source.split("\n").filter((line) => DIRECT_WRITE.test(line));
}

describe("test files change process.env only through scopedEnv", () => {
  it("flags every way of writing process.env", () => {
    for (const line of [
      `process.env.HOME = "/x";`,
      `process.env.HOME ??= "/x";`,
      `process.env[name] = "x";`,
      `delete process.env.TZ;`,
      `delete process.env[key];`,
      `Object.assign(process.env, { A: "1" });`,
      `process.env = {};`,
    ]) {
      expect(directWrites(line)).toEqual([line]);
    }
  });

  it("lets reads, comparisons and scopedEnv calls through", () => {
    for (const line of [
      `const home = process.env.HOME;`,
      `expect(process.env.HOME).toBe("x");`,
      `if (process.env.HOME === "x") {}`,
      `env.set("HOME", "/x"); env.unset("TZ");`,
      `const child = { ...process.env, A: "1" };`,
    ]) {
      expect(directWrites(line)).toEqual([]);
    }
  });

  it("holds for every test file and fixture", async () => {
    const root = join(import.meta.dir, "../..");
    const offenders: string[] = [];
    const files = new Set<string>();
    for (const pattern of ["{src,tools}/**/{__tests__,testing}/**/*.{ts,tsx}", "{src,tools}/**/*.test.{ts,tsx}"]) {
      for await (const file of new Glob(pattern).scan(root)) files.add(file);
    }
    for (const file of files) {
      // This file holds the samples above; scoped-env.ts is the one place that writes.
      if (file === "tools/__tests__/env-restore.test.ts" || file === "src/lib/testing/scoped-env.ts") continue;
      const lines = directWrites(await Bun.file(join(root, file)).text());
      if (lines.length) offenders.push(`${file}: ${lines.map((line) => line.trim()).join(" | ")}`);
    }
    expect(offenders).toEqual([]);
  });
});
