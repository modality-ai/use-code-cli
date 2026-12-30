import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "bun:test";

/**
 * S3b: Chrome flags "A form field element should have an id or name". The SSR
 * walk (runner web-page.test) covers what pages render on load; this covers
 * every field in the source, including ones only a dialog or picker renders.
 */
const SRC = join(import.meta.dir, "..", "..");
function* tsx(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    if (n === "__tests__" || n === "node_modules") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* tsx(p);
    else if (n.endsWith(".tsx")) yield p;
  }
}
/** The opening tag from `start`, skipping `{…}` expressions (which may hold `>`). */
function openingTag(s: string, start: number): string {
  let depth = 0;
  let i = start;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) break;
  }
  return s.slice(start, i + 1);
}

describe("form fields in src/web + src/lib", () => {
  it("every <input>/<select>/<textarea> has an id or name (or forwards props that carry one)", () => {
    const bare: string[] = [];
    for (const root of ["web", "lib"]) {
      for (const file of tsx(join(SRC, root))) {
        const s = readFileSync(file, "utf8");
        for (const m of s.matchAll(/<(input|select|textarea)\b/g)) {
          const tag = openingTag(s, m.index!);
          if (/\s(id|name)=/.test(tag) || /\{\.\.\./.test(tag)) continue;
          bare.push(`${relative(SRC, file)}:${s.slice(0, m.index).split("\n").length}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });

  it("the prop-forwarding AutoGrowTextarea is always given an id", () => {
    const callers: string[] = [];
    for (const file of tsx(join(SRC, "web"))) {
      const s = readFileSync(file, "utf8");
      for (const m of s.matchAll(/<AutoGrowTextarea\b/g)) {
        if (!/\s(id|name)=/.test(openingTag(s, m.index!))) callers.push(relative(SRC, file));
      }
    }
    expect(callers).toEqual([]);
  });
});
