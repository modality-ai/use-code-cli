import { describe, expect, it } from "bun:test";
import { terminalHref } from "../terminal-href";
import { inTurn } from "../../__tests__/named-cases";

describe("terminalHref", () => {
  it("terminalHref", () => inTurn({
    "builds the web terminal path for a job id": () => {
      expect(terminalHref("pty-1-93143")).toBe("/my/terminal/pty-1-93143");
      expect(terminalHref("  pty-2-7  ")).toBe("/my/terminal/pty-2-7");
    },
    "encodes the id so it stays one path segment": () => {
      expect(terminalHref("a/b?c#d")).toBe("/my/terminal/a%2Fb%3Fc%23d");
    },
    "is null without a job": () => {
      for (const id of [null, undefined, "", "   "]) expect(terminalHref(id)).toBeNull();
    },
  }));
});
