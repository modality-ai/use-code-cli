import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { render } from "reshow-unit";
import { SideBarColumn } from "../SideBarColumn";

/**
 * Phase 21 T8: below lg the left column (the default row, a page column, the
 * collapsed strip) stays pinned at the top of the viewport while the page
 * scrolls: sticky, in the flow, over page content and under every overlay.
 */
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const css = read("../../../../styles/index.css");

/** The body of the first `@media (max-width: 63.98rem)` block that holds `needle`. */
function phoneBlock(needle: string): string {
  let from = 0;
  for (;;) {
    const at = css.indexOf("@media (max-width: 63.98rem) {", from);
    if (at < 0) throw new Error("no phone block with " + needle);
    let depth = 0;
    let i = css.indexOf("{", at);
    const open = i;
    for (; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) break;
    }
    const body = css.slice(open + 1, i);
    if (body.includes(needle)) return body;
    from = i;
  }
}
const rule = (block: string, selector: string) => {
  const at = block.indexOf(selector + " {");
  expect(at).toBeGreaterThanOrEqual(0);
  return block.slice(at, block.indexOf("}", at));
};
const phone = phoneBlock("aside[data-sidebar] {");

afterEach(() => cleanup());

describe("the pinned phone bar (index.css)", () => {
  it("every left column is sticky at top 0, z 30, only below lg", () => {
    const r = rule(phone, "aside[data-sidebar]");
    expect(r).toContain("position: sticky;");
    expect(r).toContain("top: 0;");
    expect(r).toContain("z-index: 30;");
    // The gutters beside/above are painted paper; the offset keeps it off the content below.
    expect(r).toContain("box-shadow: 0 -1rem 0 1rem var(--color-paper);");
    // Nowhere outside the phone block: lg+ stays the fixed left column.
    const outside = css.replace(phone, "");
    expect(outside).not.toMatch(/aside\[data-sidebar\][^{]*\{[^}]*position: sticky/);
  });

  it("T36: there is no collapsed strip, so the bar's one box-shadow (the gutter paint) is never overridden", () => {
    expect(phone).not.toContain('body:has(#sidebar-toggle:checked) [data-sidebar="page"] {');
    expect(phone).not.toContain("inset 0 0 0 1px var(--color-border)");
  });

  it("a page column is capped so a long body scrolls inside instead of eating the screen", () => {
    expect(rule(phone, 'aside[data-sidebar="page"]')).toContain("max-height: 40dvh;");
  });

  it("--sidebar-pin-h: 48px untitled row, 46px titled body-less page column, 0 for an empty (hidden) one; the collapsed state never changes it (T36)", () => {
    expect(rule(phone, ":root")).toContain("--sidebar-pin-h: 3rem;");
    const bodyless = ':root:has(aside[data-sidebar="page"][data-sidebar-bodyless])';
    const empty = ':root:has(aside[data-sidebar="page"][data-sidebar-empty])';
    expect(rule(phone, bodyless)).toContain("--sidebar-pin-h: 2.875rem;");
    expect(rule(phone, empty)).toContain("--sidebar-pin-h: 0px;");
    // Same specificity: the empty rule (empty implies body-less) must come later.
    expect(phone.indexOf(empty)).toBeGreaterThan(phone.indexOf(bodyless));
    // T36: no phone height reads the collapse checkbox (the 44px strip is gone).
    expect(phone).not.toMatch(/:root:has\(#sidebar-toggle:checked\)/);
    // In-page jumps and focus scrolling land below the bar.
    expect(rule(phone, ":root")).toContain("scroll-padding-top: calc(var(--sidebar-pin-h) + 0.75rem);");
  });
});

/** The body of the first `@media (min-width: 64rem)` block. */
function lgBlock(): string {
  const at = css.indexOf("@media (min-width: 64rem) {");
  let depth = 0;
  let i = css.indexOf("{", at);
  const open = i;
  for (; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) break;
  }
  return css.slice(open + 1, i);
}
const COLLAPSED_HIDES = "body:has(#sidebar-toggle:checked) :is([data-sidebar-header], [data-sidebar-body], [data-sidebar-resize])";
const OPEN_HIDES_RAIL = "body:not(:has(#sidebar-toggle:checked)) [data-sidebar-rail]";

describe("T36 (D1 Q4 = b): no left column collapses on phones (index.css)", () => {
  it("the collapse state applies from lg up only: both hide rules sit in the lg block and nowhere else", () => {
    const lg = lgBlock();
    expect(rule(lg, COLLAPSED_HIDES)).toContain("display: none;");
    expect(rule(lg, OPEN_HIDES_RAIL)).toContain("display: none;");
    const outside = css.replace(lg, "");
    expect(outside).not.toContain(COLLAPSED_HIDES);
    expect(outside).not.toContain(OPEN_HIDES_RAIL);
  });

  it("no phone rule reads the collapse checkbox for a column, and the old default-only overrides are gone", () => {
    expect(phone).not.toMatch(/#sidebar-toggle:checked\)[^{]*\[data-sidebar/);
    expect(phone).not.toContain('[data-sidebar="default"] :is([data-sidebar-header], [data-sidebar-rail])');
    expect(phone).not.toContain('[data-sidebar="default"] [data-sidebar-body]');
  });

  it("the #sidebar-toggle checkbox is display:none below lg (out of reach; :checked still holds the desktop state)", () => {
    expect(rule(phone, "#sidebar-toggle")).toContain("display: none;");
    expect(lgBlock()).not.toContain("#sidebar-toggle {");
  });

  it("lg+ is unchanged: the desktop rail still collapses every column", () => {
    expect(lgBlock()).toMatch(/body:has\(#sidebar-toggle:checked\) \[data-sidebar\] \{\s*width: 2\.75rem;\s*padding: 0;/);
  });
});

describe("the markup the rules read", () => {
  it("a body-less column is marked data-sidebar-bodyless; one with a body is not", () => {
    const bare = render(<div><SideBarColumn title="Left" /></div>);
    expect(bare.container.querySelector("aside")!.hasAttribute("data-sidebar-bodyless")).toBe(true);
    cleanup();
    const full = render(<div><SideBarColumn variant="default"><p>x</p></SideBarColumn></div>);
    expect(full.container.querySelector("aside")!.hasAttribute("data-sidebar-bodyless")).toBe(false);
  });

  it("the session context bar sticks just under the pinned bar below lg (not the old fixed 48px)", () => {
    const src = read("../../session/[name]/ContextBar.client.tsx");
    expect(src).toContain("sticky top-0 z-10");
    expect(src).toContain("max-lg:top-(--sidebar-pin-h)");
    expect(src).not.toContain("max-lg:top-12");
  });

  it("every overlay sits above the bar (z 40+); the page's own fixed bars sit at the bottom", () => {
    const sw = read("../../session/[name]/SessionSwitcher.client.tsx");
    expect(sw).toContain("fixed top-16 left-1/2 z-50");
    expect(sw).toContain("fixed inset-0 z-40");
    const picker = read("../../session/[name]/SelectorPicker.client.tsx");
    expect(picker).toContain("fixed inset-0 z-[55]");
    expect(picker).toContain("fixed inset-x-0 bottom-0 z-[60]");
    expect(read("../../schedule/ConfirmDialog.tsx")).toContain("fixed inset-0 z-50");
    // The session composer bar is fixed to the bottom, so it never meets the top bar.
    expect(read("../../session/[name]/SessionView.client.tsx")).toContain("fixed right-0 bottom-0 left-0 z-20");
  });
});

describe("Phase 21 T9: lg+ offsets follow the left column's edge", () => {
  const lg = (() => {
    const at = css.indexOf("@media (min-width: 64rem) {\n  body {");
    expect(at).toBeGreaterThanOrEqual(0);
    return css.slice(at, css.indexOf("\n}\n", at));
  })();

  it("the session composer bar starts at --sidebar-edge, not the old 112px nav", () => {
    const view = read("../../session/[name]/SessionView.client.tsx");
    expect(view).toContain('"bg-surface fixed right-0 bottom-0 left-0 z-20 py-2 lg:left-(--sidebar-edge)"');
    expect(view).not.toContain("lg:left-28");
  });

  it("--sidebar-edge is set on body at lg (open = --sidebar-w, collapsed = 44px), so every page's bar inherits it", () => {
    expect(rule(lg, "body")).toContain("--sidebar-edge: var(--sidebar-w);");
    expect(rule(lg, "body:has(#sidebar-toggle:checked)")).toContain("--sidebar-edge: 2.75rem;");
  });

  it("the body's reservation comes from index.css alone: the dead lg:pl-28 class is gone", () => {
    expect(rule(lg, "body")).toContain("padding-left: var(--sidebar-edge);");
    expect(read("../../../layout.tsx")).not.toContain("pl-28");
  });

  it("no hard-coded old nav width is left as a left-edge offset in app code", () => {
    const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const roots = [new URL("../../../", import.meta.url).pathname, new URL("../../../../lib/", import.meta.url).pathname];
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (n === "__tests__" || n === "node_modules") continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(tsx?|css)$/.test(n) && /\b(?:lg:)?(?:left|ml|pl|ms|ps|start|inset-x)-28\b|left:\s*(?:7rem|112px)/.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    roots.forEach(walk);
    expect(hits).toEqual([]);
  });
});
