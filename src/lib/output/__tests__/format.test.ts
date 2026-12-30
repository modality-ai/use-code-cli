import { describe, expect, it } from "bun:test";
import {
  escHtml,
  formatTime,
  normalizeText,
  oneLine,
  plural,
  preHtml,
} from "../format";
import { inTurn } from "../../__tests__/named-cases";

describe("oneLine", () => {
  it("oneLine", () => inTurn({
    "collapses whitespace and trims": () => {
      expect(oneLine("a\n  b\t c ", 80)).toBe("a b c");
    },
    "clips past max with an ellipsis": () => {
      expect(oneLine("abcdef", 4)).toBe("abc…");
    },
    "keeps text at exactly max": () => {
      expect(oneLine("abcd", 4)).toBe("abcd");
    },
  }));
});

describe("normalizeText", () => {
  it("normalizeText", () => inTurn({
    "collapses whitespace in strings": () => {
      expect(normalizeText("  a\n b\t c  ")).toBe("a b c");
    },
    "returns empty for non-string metadata": () => {
      expect(normalizeText(42)).toBe("");
      expect(normalizeText(null)).toBe("");
      expect(normalizeText(undefined)).toBe("");
    },
  }));
});

describe("plural", () => {
  it("plural", () => inTurn({
    "pluralises zero": () => {
      expect(plural(0, "session")).toBe("0 sessions");
    },
    "keeps one singular": () => {
      expect(plural(1, "session")).toBe("1 session");
    },
    "pluralises many": () => {
      expect(plural(2, "session")).toBe("2 sessions");
    },
  }));
});

describe("formatTime", () => {
  it("formatTime", () => inTurn({
    "returns empty for an absent timestamp": () => {
      expect(formatTime(undefined)).toBe("");
      expect(formatTime(0)).toBe("");
    },
    "renders sv-SE local time to the second": () => {
      expect(formatTime(1735689600000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    },
  }));
});

describe("escHtml", () => {
  it("escHtml", () => inTurn({
    "escapes ampersands, angle brackets": () => {
      expect(escHtml("a < b & c > d")).toBe("a &lt; b &amp; c &gt; d");
    },
    "leaves plain text unchanged": () => {
      expect(escHtml("hello")).toBe("hello");
    },
  }));
});

describe("preHtml", () => {
  it("preHtml escapes and keeps the text, never as markdown", () => inTurn({
    "wraps text in a whitespace-pre-wrap pre block": () => {
      expect(preHtml("hello")).toBe('<pre class="whitespace-pre-wrap break-words">hello</pre>');
    },
    "escapes HTML special characters": () => {
      expect(preHtml("a < b & c > d")).toBe('<pre class="whitespace-pre-wrap break-words">a &lt; b &amp; c &gt; d</pre>');
    },
    "preserves newlines": () => {
      expect(preHtml("line1\nline2")).toBe('<pre class="whitespace-pre-wrap break-words">line1\nline2</pre>');
    },
    "does not interpret markdown": () => {
      const out = preHtml("line1\nline2 **bold** <tag>");
      expect(out).toContain("line1\nline2 **bold** &lt;tag&gt;");
      expect(out).not.toContain("<strong>");
      expect(out).not.toContain("<p>");
    },
    "handles empty text": () => {
      expect(preHtml("")).toBe('<pre class="whitespace-pre-wrap break-words"></pre>');
    },
  }));

  it("preHtml turns bash stream tags into colours", () => inTurn({
    "strips bash stream tags and colours stdout and stderr": () => {
      const out = preHtml("<bash-stdout>ok</bash-stdout><bash-stderr>bad</bash-stderr>");
      expect(out).toBe(
        '<pre class="whitespace-pre-wrap break-words">' +
          '<span class="text-text-primary">ok</span>' +
          '<span class="text-orange">bad</span>' +
          "</pre>",
      );
      expect(out).not.toContain("bash-stdout");
    },
    "keeps and escapes text between and around bash stream tags": () => {
      const out = preHtml("before <bash-stdout>a & b</bash-stdout> after");
      expect(out).toContain("before ");
      expect(out).toContain("a &amp; b");
      expect(out).toContain(" after");
    },
  }));

  it("preHtml links URLs, outside bash stream tags too", () => inTurn({
    "linkifies URLs outside bash stream tags": () => {
      const out = preHtml("<bash-stdout>x</bash-stdout> see https://example.com/a");
      expect(out).toContain('<a href="https://example.com/a"');
    },
    "linkifies URLs in plain text": () => {
      const out = preHtml("see https://example.com/a");
      expect(out).toContain('<a href="https://example.com/a"');
      expect(out).toContain(">https://example.com/a</a>");
    },
  }));
});
