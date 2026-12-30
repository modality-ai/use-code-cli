import { describe, expect, it } from "bun:test";
import { looksLikeAgentBin, unquoteAgentBin } from "../agent-command";

describe("looksLikeAgentBin", () => {
  it("accepts one word or one quoted path", () => {
    expect(looksLikeAgentBin("/opt/bin/claude")).toBe(true);
    expect(looksLikeAgentBin("'/w/my tools/claude'")).toBe(true);
    expect(looksLikeAgentBin('"/w/my tools/claude"')).toBe(true);
  });

  it("refuses extra words, even between quotes", () => {
    expect(looksLikeAgentBin("claude --model opus")).toBe(false);
    expect(looksLikeAgentBin("'claude' --model 'opus'")).toBe(false);
  });
});

describe("unquoteAgentBin", () => {
  it("removes one pair of surrounding quotes only", () => {
    expect(unquoteAgentBin(" '/w/my tools/claude' ")).toBe("/w/my tools/claude");
    expect(unquoteAgentBin("/opt/bin/claude")).toBe("/opt/bin/claude");
  });
});
