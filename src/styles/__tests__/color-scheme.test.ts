import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { inTurn } from "../../lib/__tests__/named-cases";

/**
 * Native scrollbars and form controls follow the active theme (Phase 21 T7).
 * The app's only theme mechanism is prefers-color-scheme (no switch, no class),
 * so color-scheme must flip on that same query, inside the dark palette block.
 */
const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

describe("color-scheme follows the theme", () => {
  it("light by default, dark in the same media query as the palette, and no other theme switch", () => inTurn({
    "light by default: an explicit `light`, never `normal` and never a blanket `light dark`": () => {
      const outside = css.replace(/@media \(prefers-color-scheme: dark\) \{[\s\S]*?\n\}\n/, "");
      expect(outside).toMatch(/:root \{\s*color-scheme: light;\s*\}/);
      expect(css).not.toMatch(/color-scheme:\s*(normal|light dark|dark light)/);
    },
    "dark inside the same prefers-color-scheme block that swaps the palette": () => {
      const dark = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/.exec(css)?.[1] ?? "";
      expect(dark).toContain("color-scheme: dark;");
      expect(dark).toContain("--color-paper: #1a1b1e;");
    },
    "there is no other theme mechanism it would have to follow": () => {
      expect(css).not.toMatch(/\[data-theme|\.dark\s*[{,]|@custom-variant dark/);
    },
  }));
});
