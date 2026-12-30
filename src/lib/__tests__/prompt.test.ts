import { describe, expect, it } from "bun:test";
import { cleanPrompt } from "../prompt";
import { named } from "./named-cases";

describe("cleanPrompt", () => {
  it("strips the wrappers around a prompt and keeps its words", async () => {
    await named("returns empty string for empty/nullish input", async () => {
      expect(cleanPrompt("")).toBe("");
      expect(cleanPrompt(null as any)).toBe("");
      expect(cleanPrompt(undefined as any)).toBe("");
    });
    await named("trims surrounding whitespace", async () => {
      expect(cleanPrompt("  hello  ")).toBe("hello");
    });
    await named("strips cross-session-message tags but keeps the body", async () => {
      expect(cleanPrompt("<cross-session-message>x</cross-session-message>hi")).toBe("xhi");
      expect(cleanPrompt("a<cross-session-message foo=\"bar\"/>b")).toBe("ab");
    });
    await named("strips auto-reply html comments", async () => {
      expect(cleanPrompt("hi <!-- use-code-cli:auto-reply hop=1 id=x -->")).toBe("hi");
    });
    await named("drops trailing cross-session boilerplate", async () => {
      expect(cleanPrompt("hello\nThis came from another Claude session\nmore stuff")).toBe("hello");
    });
    await named("strips leading 'Another Claude session sent a message:' prefix", async () => {
      expect(cleanPrompt("Another Claude session sent a message:\nhi there")).toBe("hi there");
    });
    await named("leaves normal text intact", async () => {
      expect(cleanPrompt("just a normal prompt")).toBe("just a normal prompt");
    });
  });
});