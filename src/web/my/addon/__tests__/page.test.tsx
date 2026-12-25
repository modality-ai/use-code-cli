import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup } from "@testing-library/react";
import { render } from "reshow-unit";
import React from "react";
import AddonRoute, { ADDON_REGISTRY, ADDON_TREE } from "./addon-route";
import { decodePayload } from "../../../../lib/web/server-tree";
import AddonLayout from "../layout";
import { MainColumn } from "../MainColumn";
import { RightColumn } from "../RightColumn";

afterEach(() => cleanup());

/** The app stylesheet: the rails' body reservations live there, not in markup. */
const STYLES = readFileSync(join(import.meta.dir, "../../../../styles/index.css"), "utf8");

/**
 * /my/addon is a shell: page.tsx returns the client root, which owns the
 * content columns (main, right) and both dividers; AppShell renders the nav
 * rail around it. Nothing from the session page appears here.
 */
const mount = (el: React.ReactElement) => render(el).container as HTMLElement;

describe("AddonPage", () => {
  it("renders the main and right columns", () => {
    const el = mount(<AddonRoute />);
    expect(el.querySelector('main[data-column="main"]')).toBeTruthy();
    expect(el.querySelector('aside[data-column="aside"]')).toBeTruthy();
    // The nav rail is AppShell's job, not the page's.
    expect(el.querySelector('[data-column="nav"]')).toBeNull();
    expect(el.querySelector("#side-nav")).toBeNull();
  });

  it("shows the right column under main below lg, full width (never hidden)", () => {
    const aside = mount(<AddonRoute />).querySelector('[data-column="aside"]');
    // Below lg it is a normal block in the column flow; only the fixed layout starts at lg.
    expect(aside?.className).toContain("lg:block");
    expect(aside?.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(aside?.className).toContain("w-full");
    expect(aside?.className).toContain("lg:w-(--addon-aside-w)");
  });

  it("fixes the right column and lets only it scroll from lg up", () => {
    const el = mount(<AddonRoute />);
    const aside = el.querySelector('[data-column="aside"]');
    expect(aside?.className).toContain("lg:fixed");
    expect(aside?.className).toContain("lg:right-0");
    expect(aside?.className).toContain("lg:top-0");
    expect(aside?.className).toContain("lg:bottom-0");
    expect(aside?.className).toContain("overflow-y-auto");
    // Fixed at lg means out of flow: body reserves the column's width, the same
    // way it reserves the nav's, so the app column centers between the rails.
    // The shell itself reserves nothing (it would double the space).
    expect(el.querySelector("[data-addon-shell]")?.className).not.toMatch(/\bpr-|:pr-/);
    expect(STYLES).toMatch(/body:has\(\[data-addon-shell\]\)\s*\{\s*padding-right:\s*var\(--addon-aside-w\);/);
  });

  it("collapses the right column to a rail without client JavaScript", () => {
    const el = mount(<AddonRoute />);
    const toggle = el.querySelector('input[type="checkbox"]#addon-aside-toggle');
    const aside = el.querySelector('[data-column="aside"]');
    const labels = [...(aside?.querySelectorAll('label[for="addon-aside-toggle"]') ?? [])];
    expect(toggle).toBeTruthy();
    expect(toggle?.getAttribute("aria-label")).toBe("Toggle right panel");
    // Both directions are labels for the checkbox: no JS needed. Each shows a
    // drawn icon (an svg) rather than a text glyph.
    expect(labels).toHaveLength(2);
    expect(labels.every((l) => l.querySelector("svg"))).toBe(true);
    expect(labels.map((l) => l.getAttribute("aria-label"))).toEqual([
      "Collapse right panel",
      "Expand right panel",
    ]);
    // Checked narrows the aside to the rail instead of hiding it, and body
    // reserves only the rail's width.
    expect(aside?.className).toContain("has-checked:lg:w-11");
    expect(aside?.className).not.toContain("peer-checked:hidden");
    expect(el.querySelector("[data-aside-header]")?.className).toContain("peer-checked:hidden");
    expect(el.querySelector("[data-aside-rail]")?.className).toContain("peer-checked:flex");
    // 2.75rem = 44px = the rail (has-checked:lg:w-11).
    expect(STYLES).toMatch(/body:has\(#addon-aside-toggle:checked\)\s*\{\s*padding-right:\s*2\.75rem;/);
  });

  it("carries no session page content", () => {
    const el = mount(<AddonRoute />);
    // No transcript, composer, switcher, statusbar or context bar.
    for (const sel of ["#message-window", "#chat-input", "#chat-send", "#session-switcher", "#session-state", "#context-bar"]) {
      expect(el.querySelector(sel)).toBeNull();
    }
    expect(el.querySelector("textarea")).toBeNull();
    expect(el.querySelector("form")).toBeNull();
    expect(el.textContent).not.toMatch(/Send a message/i);
    expect(el.textContent).not.toMatch(/transcript/i);
  });

  it("composes standalone column components: children fill main and the right body", () => {
    const el = mount(
      <AddonLayout>
        <MainColumn>
          <p id="main-slot">body</p>
        </MainColumn>
        <RightColumn title="Side">
          <p id="aside-slot">side</p>
        </RightColumn>
      </AddonLayout>,
    );
    expect(el.querySelector('[data-addon-shell] > main[data-column="main"] #main-slot')).toBeTruthy();
    expect(el.querySelector("[data-aside-header]")?.textContent).toContain("Side");
    const body = el.querySelector('[data-column="aside"] [data-aside-body]');
    expect(body?.querySelector("#aside-slot")).toBeTruthy();
    // Collapsed to the rail, the body hides with the header.
    expect(body?.className).toContain("peer-checked:hidden");
  });

  it("keeps the layout a bare skeleton: the columns and content come from the page", () => {
    const bare = mount(<AddonLayout />);
    expect(bare.querySelector("[data-addon-shell]")).toBeTruthy();
    expect(bare.querySelector('[data-resize="nav"]')).toBeTruthy();
    expect(bare.querySelector("main, aside")).toBeNull();
    expect(bare.textContent).toBe("");
    cleanup();
    // The page alone (its decoded payload) renders the columns but not the
    // shell: the layout is applied around it by the runner, never by the page.
    const alone = mount(<>{decodePayload(ADDON_TREE, ADDON_REGISTRY)}</>);
    expect(alone.querySelector("[data-addon-shell]")).toBeNull();
    expect(alone.querySelector('[data-column="main"]')).toBeTruthy();
    cleanup();
    const page = mount(<AddonRoute />);
    expect(page.querySelector('[data-column="main"]')?.textContent).toContain("Main");
    expect(page.querySelector("[data-aside-header]")?.textContent).toContain("Right");
    // A text title keeps its uppercase muted look, now in a block wrapper (it may hold flow content).
    const title = page.querySelector("[data-aside-title]")!;
    expect(title.tagName).toBe("DIV");
    expect(title.textContent).toBe("Right");
    expect(title.className).toBe("text-text-muted text-xs tracking-wide uppercase");
    expect(page.querySelector("[data-aside-body]")).toBeNull();
  });

  it("is a server component: its payload references only the two client columns", () => {
    const json = JSON.stringify(ADDON_TREE);
    const ids = [...json.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]).sort();
    expect(ids).toEqual(["src/web/my/addon/MainColumn.tsx#MainColumn", "src/web/my/addon/RightColumn.tsx#RightColumn"]);
    // The page itself and its helpers never reach the browser.
    expect(json).not.toContain("AddonPage");
    expect(json).not.toContain("addonTitles");
  });
});
