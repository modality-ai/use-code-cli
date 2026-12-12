import { describe, expect, it } from "bun:test";
import {
  escHtml,
  formatTime,
  normalizeText,
  oneLine,
  plural,
  preHtml,
} from "../format";

describe("oneLine", () => {
  it("collapses whitespace and trims", () => {
    expect(oneLine("a\n  b\t c ", 80)).toBe("a b c");
  });

  it("clips past max with an ellipsis", () => {
    expect(oneLine("abcdef", 4)).toBe("abc…");
  });

  it("keeps text at exactly max", () => {
    expect(oneLine("abcd", 4)).toBe("abcd");
  });
});

describe("normalizeText", () => {
  it("collapses whitespace in strings", () => {
    expect(normalizeText("  a\n b\t c  ")).toBe("a b c");
  });

  it("returns empty for non-string metadata", () => {
    expect(normalizeText(42)).toBe("");
    expect(normalizeText(null)).toBe("");
    expect(normalizeText(undefined)).toBe("");
  });
});

describe("plural", () => {
  it("pluralises zero", () => {
    expect(plural(0, "session")).toBe("0 sessions");
  });

  it("keeps one singular", () => {
    expect(plural(1, "session")).toBe("1 session");
  });

  it("pluralises many", () => {
    expect(plural(2, "session")).toBe("2 sessions");
  });
});

describe("formatTime", () => {
  it("returns empty for an absent timestamp", () => {
    expect(formatTime(undefined)).toBe("");
    expect(formatTime(0)).toBe("");
  });

  it("renders sv-SE local time to the second", () => {
    expect(formatTime(1735689600000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe("escHtml", () => {
  it("escapes ampersands, angle brackets", () => {
    expect(escHtml("a < b & c > d")).toBe("a &lt; b &amp; c &gt; d");
  });

  it("leaves plain text unchanged", () => {
    expect(escHtml("hello")).toBe("hello");
  });
});

describe("preHtml", () => {
  it("wraps text in a whitespace-pre-wrap pre block", () => {
    expect(preHtml("hello")).toBe('<pre class="whitespace-pre-wrap break-words">hello</pre>');
  });

  it("escapes HTML special characters", () => {
    expect(preHtml("a < b & c > d")).toBe('<pre class="whitespace-pre-wrap break-words">a &lt; b &amp; c &gt; d</pre>');
  });

  it("preserves newlines", () => {
    expect(preHtml("line1\nline2")).toBe('<pre class="whitespace-pre-wrap break-words">line1\nline2</pre>');
  });

  it("does not interpret markdown", () => {
    const out = preHtml("line1\nline2 **bold** <tag>");
    expect(out).toContain("line1\nline2 **bold** &lt;tag&gt;");
    expect(out).not.toContain("<strong>");
    expect(out).not.toContain("<p>");
  });

  it("handles empty text", () => {
    expect(preHtml("")).toBe('<pre class="whitespace-pre-wrap break-words"></pre>');
  });

  it("strips bash stream tags and colours stdout and stderr", () => {
    const out = preHtml("<bash-stdout>ok</bash-stdout><bash-stderr>bad</bash-stderr>");
    expect(out).toBe(
      '<pre class="whitespace-pre-wrap break-words">' +
        '<span class="text-text">ok</span>' +
        '<span class="text-red-400">bad</span>' +
        "</pre>",
    );
    expect(out).not.toContain("bash-stdout");
  });

  it("keeps and escapes text between and around bash stream tags", () => {
    const out = preHtml("before <bash-stdout>a & b</bash-stdout> after");
    expect(out).toContain("before ");
    expect(out).toContain("a &amp; b");
    expect(out).toContain(" after");
  });

  it("linkifies URLs outside bash stream tags", () => {
    const out = preHtml("<bash-stdout>x</bash-stdout> see https://example.com/a");
    expect(out).toContain('<a href="https://example.com/a"');
  });

  it("linkifies URLs in plain text", () => {
    const out = preHtml("see https://example.com/a");
    expect(out).toContain('<a href="https://example.com/a"');
    expect(out).toContain(">https://example.com/a</a>");
  });
});
