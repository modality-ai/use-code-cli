import { describe, expect, it } from "bun:test";
import { isWideChar } from "../wide-char";

const cp = (ch: string) => ch.codePointAt(0) ?? 0;

describe("isWideChar", () => {
  it("treats CJK ideographs as wide", () => {
    for (const ch of ["時", "間", "開"]) {
      expect(isWideChar(cp(ch))).toBe(true);
    }
  });

  it("treats ASCII and box-drawing characters as narrow", () => {
    for (const ch of ["A", "z", "0", " ", "\n", "│", "─", "┌", "┐", "└", "┘", "├", "┤"]) {
      expect(isWideChar(cp(ch))).toBe(false);
    }
  });

  it("treats wide emoji and CJK extension planes as wide", () => {
    expect(isWideChar(cp("⏳"))).toBe(true);
    expect(isWideChar(cp("😀"))).toBe(true);
    expect(isWideChar(0x20000)).toBe(true);
  });
});
