import { describe, expect, it } from "bun:test";
import { shellQuote } from "../shell-quote";

describe("shellQuote", () => {
  it("gives a real shell back the exact text as one word", () => {
    for (const text of ["", "plain", "it's", "''", "[data-testid='send']", "$HOME `id` $(id) \\ \"x\"", "a\nb", "-n *"]) {
      const { stdout } = Bun.spawnSync(["/bin/sh", "-c", `printf '%s|' ${shellQuote(text)}`]);
      expect(stdout.toString()).toBe(`${text}|`);
    }
  });
});
