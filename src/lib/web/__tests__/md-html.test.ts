import { describe, expect, it } from "bun:test";
import { notesHtml, sanitizeHtml } from "../md-html";
import { inTurn } from "../../__tests__/named-cases";

describe("md-html", () => {
  it("unsafe URLs are neutralized in every spelling", () => inTurn({
    "neutralizes javascript URLs while keeping the link usable": () => {
      const html = sanitizeHtml(
        '<a href="javascript:alert(1)">click</a><img src="javascript:alert(1)">',
      );
      expect(html).toBe('<a href="#">click</a><img src="#">');
    },
    "neutralizes entity-encoded, control-character, and data URLs": () => {
      const html = sanitizeHtml([
        '<a href="java&#x73;cript:alert(1)">a</a>',
        '<a href="java&Tab;script:alert(1)">b</a>',
        '<a href="data:text/html,x">c</a>',
      ].join(""));
      expect(html).toBe('<a href="#">a</a><a href="#">b</a><a href="#">c</a>');
    },
  }));

  it("strips style and class attributes from allowed tags", () => {
    const html = sanitizeHtml('<p style="color:red" class="x">ok</p><span class=y>hi</span>');
    expect(html).toBe("<p>ok</p><span>hi</span>");
  });

  it("returns null for empty notes and renders owner markdown directly", () => {
    expect(notesHtml(null)).toBeNull();
    expect(notesHtml(undefined)).toBeNull();
    expect(notesHtml("")).toBeNull();
    expect(notesHtml("**bold**")).toContain("<strong>bold</strong>");
  });
});
