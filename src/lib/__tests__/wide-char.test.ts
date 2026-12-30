import { describe, expect, it } from "bun:test";
import { isWideChar } from "../wide-char";
import { inTurn } from "./named-cases";

const cp = (ch: string) => ch.codePointAt(0) ?? 0;

describe("isWideChar", () => {
  it("isWideChar: CJK and wide emoji, not ASCII or box drawing", () => inTurn({
    "treats CJK ideographs as wide": () => {
      for (const ch of ["時", "間", "開"]) {
        expect(isWideChar(cp(ch))).toBe(true);
      }
    },
    "treats ASCII and box-drawing characters as narrow": () => {
      for (const ch of ["A", "z", "0", " ", "\n", "│", "─", "┌", "┐", "└", "┘", "├", "┤"]) {
        expect(isWideChar(cp(ch))).toBe(false);
      }
    },
    "treats wide emoji and CJK extension planes as wide": () => {
      expect(isWideChar(cp("⏳"))).toBe(true);
      expect(isWideChar(cp("😀"))).toBe(true);
      expect(isWideChar(0x20000)).toBe(true);
    },
  }));
});
