import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Avatar from "../Avatar.client";

describe("Avatar", () => {
  it("shows the hero initial, falls back to >_ without a hero, and tags the status dot", () => {
    const html = [
      renderToStaticMarkup(<Avatar hero="  james" status="busy" />),
      renderToStaticMarkup(<Avatar hero="   " status="shell" />),
      renderToStaticMarkup(<Avatar />),
    ];
    const summary = html.map((h) => ({
      text: h.replace(/<[^>]+>/g, ""),
      dot: h.match(/data-status-dot="([^"]+)"/)?.[1],
    }));
    expect(summary).toEqual([
      { text: "J", dot: "busy" },
      { text: "&gt;_", dot: "shell" },
      { text: "&gt;_", dot: "unknown" },
    ]);
  });

  const cls = (html: string, re: RegExp) => html.match(re)?.[1]?.split(/\s+/) ?? [];
  const fill = (html: string) => cls(html, /^<span[^>]*class="([^"]+)"/);
  const ring = (html: string) => cls(html, /<span data-status-dot="[^"]+" class="([^"]+)"/);

  it("po owns the fill (violet) even when current; the dot ring follows the enclosing fill", () => {
    const po = renderToStaticMarkup(<Avatar hero="SARAH" status="idle" po />);
    const poCurrent = renderToStaticMarkup(<Avatar hero="SARAH" status="idle" po current />);
    expect(fill(po)).toEqual(expect.arrayContaining(["bg-accent-po", "text-surface"]));
    expect(fill(poCurrent)).toEqual(expect.arrayContaining(["bg-accent-po", "text-surface"]));
    expect(fill(poCurrent)).not.toContain("bg-accent-collaboration");
    expect(ring(po)).toContain("ring-po-soft");
    // PO + current sits on a teal-soft card/pill: current wins the ring.
    expect(ring(poCurrent)).toContain("ring-teal-soft");
    expect(ring(poCurrent)).not.toContain("ring-po-soft");
  });

  it("po defaults to false: existing callers render byte-identical markup", () => {
    for (const props of [{ hero: "JAMES", status: "busy" }, { hero: "JAMES", status: "idle", current: true }, { status: "shell" }]) {
      expect(renderToStaticMarkup(<Avatar {...props} />)).toBe(renderToStaticMarkup(<Avatar {...props} po={false} />));
    }
    const plain = renderToStaticMarkup(<Avatar hero="JAMES" status="idle" />);
    const current = renderToStaticMarkup(<Avatar hero="JAMES" status="idle" current />);
    expect(fill(plain)).toContain("bg-shell");
    expect(ring(plain)).toContain("ring-surface");
    expect(fill(current)).toContain("bg-accent-collaboration");
    expect(ring(current)).toContain("ring-teal-soft");
  });
});
