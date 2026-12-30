import { describe, expect, it } from "bun:test";
import { shortenPath } from "../shorten-path";
import { inTurn } from "./named-cases";

const CWD = "/Volumes/GoldenSnake/git/use-code-cli";

describe("shortenPath", () => {
  it("short, empty or odd input comes back unharmed", () => inTurn({
    "returns short paths untouched": () => {
      expect(shortenPath("/tmp", 20)).toBe("/tmp");
      expect(shortenPath("relative/dir", 50)).toBe("relative/dir");
    },
    "handles trailing slashes and empty segments": () => {
      expect(shortenPath("/Volumes/GoldenSnake/git/use-code-cli/", 18)).toBe("…/git/use-code-cli");
    },
    "returns empty-ish input unchanged": () => {
      expect(shortenPath("", 10)).toBe("");
      expect(shortenPath("/a/b", 0)).toBe("/a/b");
    },
    "handles non-finite maxLength": () => {
      expect(shortenPath(CWD, Number.POSITIVE_INFINITY)).toBe(CWD);
      expect(shortenPath(CWD, Number.NaN)).toBe(CWD);
    },
  }));

  it("a long path keeps its tail and never exceeds the width", () => inTurn({
    "keeps the tail and elides from the start": () => {
      const short = shortenPath(CWD, 20);
      expect(short.startsWith("…/")).toBe(true);
      expect(short.endsWith("/use-code-cli")).toBe(true);
      expect(short.length).toBeLessThanOrEqual(20);
      expect(short).toBe("…/GoldenSnake/git/use-code-cli".slice(0, 1) + short.slice(1));
    },
    "drops whole segments as width shrinks": () => {
      expect(shortenPath(CWD, 30)).toBe("…/GoldenSnake/git/use-code-cli");
      expect(shortenPath(CWD, 18)).toBe("…/git/use-code-cli");
      expect(shortenPath(CWD, 14)).toBe("…/use-code-cli");
    },
    "never exceeds maxLength": () => {
      for (let max = 1; max <= CWD.length + 5; max++) {
        expect(shortenPath(CWD, max).length).toBeLessThanOrEqual(max);
      }
    },
    "clips the last segment when it alone is too long": () => {
      const short = shortenPath("/a/very-long-final-folder-name", 10);
      expect(short.startsWith("…")).toBe(true);
      expect(short.endsWith("-name")).toBe(true);
      expect(short.length).toBe(10);
    },
  }));
});
