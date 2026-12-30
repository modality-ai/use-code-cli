import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import React from "react";
import { render, cleanIt } from "reshow-unit";
import { jsdom } from "reshow-unit-dom";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import MdContent from "../../lib/ui/molecules/MdContent";
import { inTurn } from "../../lib/__tests__/named-cases";

describe("long English overflow (css)", () => {
  const setUp = () => {
    jsdom();
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "index.css"), "utf8");
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
  };
  beforeEach(setUp);
  const tearDown = () => {
    cleanIt();
  };
  afterEach(tearDown);

  it("long tokens wrap, in a code block and on the page itself", () => inTurn({
    "wraps a long unbreakable token in a markdown code block": () => {
      const { container } = render(
        React.createElement(MdContent, {
          html: `<pre>${"a".repeat(200)}</pre>`,
          className: "entry-body md-content",
        }),
      );
      const pre = container.querySelector("pre") as HTMLElement;
      const cs = (window as any).getComputedStyle(pre);
      expect(cs.overflowWrap).toBe("anywhere");
      expect(cs.whiteSpace).toBe("pre-wrap");
      expect(cs.wordBreak).toBe("break-word");
      const cls = (container.firstElementChild as HTMLElement).className;
      expect(cls).toContain("[&_pre]:whitespace-pre-wrap");
      expect(cls).toContain("[&_pre]:[overflow-wrap:anywhere]");
      expect(cls).toContain("[&_pre]:[word-break:break-word]");
    },
    "protects html/body/#root from horizontal overflow": () => {
      const root = document.getElementById("root") || document.createElement("div");
      root.id = "root";
      document.body.appendChild(root);
      const cs = (window as any).getComputedStyle(document.documentElement);
      expect(cs.overflowWrap).toBe("anywhere");
      expect(cs.wordBreak).toBe("break-word");
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("markdown presentation is on the element, not in the stylesheet", () => inTurn({
    "carries markdown presentation as Tailwind arbitrary variants": () => {
      const { container } = render(React.createElement(MdContent, { html: "<p>x</p>" }));
      const cls = (container.firstElementChild as HTMLElement).className;
      for (const token of [
        "[&_p]:mt-1", "[&_p]:mb-1",
        "[&_h1]:text-lg", "[&_h2]:text-base", "[&_h3]:text-sm",
        "[&_blockquote]:border-l-2", "[&_blockquote]:pl-3", "[&_blockquote]:text-text-muted",
        "[&_ul]:list-disc", "[&_ul]:pl-6", "[&_ul]:mt-1", "[&_ul]:mb-1",
        "[&_ol]:list-decimal", "[&_ol]:pl-6", "[&_ol]:mt-1", "[&_ol]:mb-1",
        "[&_li]:mt-0.5", "[&_li]:mb-0.5",
        "[&_table]:border-collapse", "[&_table]:mt-2", "[&_table]:mb-2",
        "[&_th]:border", "[&_th]:border-border", "[&_th]:px-2.5", "[&_th]:py-1", "[&_th]:text-left", "[&_th]:font-semibold",
        "[&_td]:border", "[&_td]:border-border", "[&_td]:px-2.5", "[&_td]:py-1", "[&_td]:text-left",
        "[&_pre]:min-w-0", "[&_pre]:max-w-full", "[&_pre_code]:whitespace-pre-wrap",
      ]) expect(cls).toContain(token);
    },
    "keeps .md-content presentation out of the stylesheet": () => {
      const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "index.css"), "utf8");
      for (const selector of [
        ".md-content p", ".md-content ul", ".md-content ol", ".md-content li",
        ".md-content table", ".md-content th", ".md-content td", ".md-content pre",
      ]) expect(css).not.toContain(selector);
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("keeps native date/time picker indicators pointer-clickable", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "index.css"), "utf8");
    for (const id of ["schedule-pick-date", "schedule-time", "schedule-end-date"]) {
      expect(css).toContain(`#${id}`);
    }
    expect(css).toMatch(/::-webkit-calendar-picker-indicator\s*\{[^}]*cursor:\s*pointer/);
  });
});
