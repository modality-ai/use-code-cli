import { afterEach, describe, expect, it } from "bun:test";
import { render, cleanIt } from "reshow-unit";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import AddonRoute, { ADDON_REGISTRY, ADDON_TREE } from "./addon-route";
import { decodePayload } from "../../../../lib/web/server-tree";
import AddonLayout from "../layout";
import { MainColumn } from "../MainColumn";
import { RightColumn } from "../RightColumn";
import { named } from "../../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

/** The app stylesheet: the rails' body reservations live there, not in markup. */
const STYLES = readFileSync(join(import.meta.dir, "../../../../styles/index.css"), "utf8");

/**
 * /my/addon is a shell: page.tsx returns the client root, which owns the
 * content columns (main, right) and both dividers; AppShell renders the nav
 * rail around it. Nothing from the session page appears here.
 */
const mount = (el: React.ReactElement) => render(el).container as HTMLElement;

describe("AddonPage", () => {
  it("the page brings its columns and their content, the layout only the shell", async () => {
    await named("renders the main and right columns", async () => {
      const el = mount(<AddonRoute />);
      expect(el.querySelector('main[data-column="main"]')).toBeTruthy();
      expect(el.querySelector('aside[data-column="aside"]')).toBeTruthy();
      // The nav rail is AppShell's job, not the page's.
      expect(el.querySelector('[data-column="nav"]')).toBeNull();
      expect(el.querySelector('nav[aria-label="Main"]')).toBeNull();
    });
    cleanIt({ withoutJsdom: true });
    await named("composes standalone column components: children fill main and the right body", async () => {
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
    cleanIt({ withoutJsdom: true });
    await named("keeps the layout a bare skeleton: the columns and content come from the page", async () => {
      const bare = mount(<AddonLayout />);
      expect(bare.querySelector("[data-addon-shell]")).toBeTruthy();
      // Phase 21: no nav handle any more; the left column brings its own.
      expect(bare.querySelector('[data-resize="nav"]')).toBeNull();
      expect(bare.querySelector("[data-sidebar-resize]")).toBeNull();
      expect(bare.querySelector("main, aside")).toBeNull();
      expect(bare.textContent).toBe("");
      cleanIt({ withoutJsdom: true });
      // The page alone (its decoded payload) renders the columns but not the
      // shell: the layout is applied around it by the runner, never by the page.
      const alone = mount(<>{decodePayload(ADDON_TREE, ADDON_REGISTRY)}</>);
      expect(alone.querySelector("[data-addon-shell]")).toBeNull();
      expect(alone.querySelector('[data-column="main"]')).toBeTruthy();
      cleanIt({ withoutJsdom: true });
      const page = mount(<AddonRoute />);
      expect(page.querySelector('[data-column="main"]')?.textContent).toContain("Main");
      expect(page.querySelector("[data-aside-header]")?.textContent).toContain("Right");
      // A text title keeps its uppercase muted look, now in a block wrapper (it may hold flow content).
      const title = page.querySelector("[data-aside-title]")!;
      expect(title.tagName).toBe("DIV");
      expect(title.textContent).toBe("Right");
      expect(title.className).toBe("text-text-muted min-w-0 flex-1 overflow-hidden text-xs tracking-wide uppercase");
      expect(page.querySelector("[data-aside-body]")).toBeNull();
    });
  });

  it("the right column is in the flow below lg, fixed from lg up, and narrows to a rail by its checkbox", async () => {
    await named("shows the right column under main below lg, full width (never hidden)", async () => {
      const aside = mount(<AddonRoute />).querySelector('[data-column="aside"]');
      // Below lg it is a normal (flex-column) block in the flow; only the fixed layout starts at lg.
      expect(aside?.className).toContain("lg:flex");
      expect(aside?.className).not.toMatch(/(^|\s)hidden(\s|$)/);
      expect(aside?.className).toContain("w-full");
      expect(aside?.className).toContain("lg:w-(--addon-aside-w)");
    });
    cleanIt({ withoutJsdom: true });
    await named("fixes the right column and lets only it scroll from lg up", async () => {
      const el = mount(<AddonRoute />);
      const aside = el.querySelector('[data-column="aside"]');
      expect(aside?.className).toContain("lg:fixed");
      expect(aside?.className).toContain("lg:right-0");
      expect(aside?.className).toContain("lg:top-0");
      expect(aside?.className).toContain("lg:bottom-0");
      // Only its body scrolls (Phase 21 T6): the aside itself is a non-scrolling
      // flex column, so its handle keeps the full height.
      expect(aside?.className).toContain("overflow-hidden");
      expect(aside?.className).not.toContain("overflow-y-auto");
      // Fixed at lg means out of flow: body reserves the column's width, the same
      // way it reserves the nav's, so the app column centers between the rails.
      // The shell itself reserves nothing (it would double the space).
      expect(el.querySelector("[data-addon-shell]")?.className).not.toMatch(/\bpr-|:pr-/);
      expect(STYLES).toMatch(/body:has\(\[data-addon-shell\]\)\s*\{\s*padding-right:\s*var\(--addon-aside-w\);/);
    });
    cleanIt({ withoutJsdom: true });
    await named("collapses the right column to a rail without client JavaScript", async () => {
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
  });

  it("is a server component: its payload references only its client modules (3 columns + the return label)", () => {
    const json = JSON.stringify(ADDON_TREE);
    const ids = [...json.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]).sort();
    expect(ids).toEqual(["src/web/my/ReturnLabel.tsx#ReturnLabel", "src/web/my/addon/MainColumn.tsx#MainColumn", "src/web/my/addon/RightColumn.tsx#RightColumn", "src/web/my/addon/SideBarColumn.tsx#SideBarColumn"]);
    // The page itself and its helpers never reach the browser.
    expect(json).not.toContain("AddonPage");
    expect(json).not.toContain("addonTitles");
  });
});

describe("Phase 21 T6: the right column's handle never scrolls away", () => {
  it("the aside is clipped and only its body scrolls, so the handle spans it", async () => {
    await named("the aside is a clipped flex column; only the body scrolls; the handle spans the aside", async () => {
      const el = mount(<AddonRoute />);
      const aside = el.querySelector<HTMLElement>('[data-column="aside"]')!;
      const cls = aside.className.split(/\s+/);
      for (const c of ["flex", "flex-col", "overflow-hidden", "lg:flex", "lg:fixed", "lg:h-dvh"]) expect(cls).toContain(c);
      expect(cls).not.toContain("overflow-y-auto");
      expect(cls).not.toContain("lg:block");
      // The handle is a direct child, absolute top-0 bottom-0: in a non-scrolling
      // aside that is the column's full height, whatever the body holds.
      const handle = aside.querySelector<HTMLElement>(':scope > [data-resize="aside"]')!;
      for (const c of ["absolute", "top-0", "bottom-0", "left-0"]) expect(handle.className.split(/\s+/)).toContain(c);
      // The header stays put; collapsed/maximized behaviour keeps its classes.
      expect(aside.querySelector("[data-aside-header]")!.className).toContain("shrink-0");
      for (const c of ["has-checked:lg:w-11", "has-checked:lg:p-0", "lg:group-data-expanded/shell:left-(--sidebar-edge)", "lg:group-data-expanded/shell:w-auto"]) {
        expect(cls).toContain(c);
      }
    });
    cleanIt({ withoutJsdom: true });
    await named("the body is the scroller (vertical only) and still hides on collapse", async () => {
      const el = mount(<AddonRoute />);
      const body = el.querySelector<HTMLElement>('[data-column="aside"] [data-aside-body]');
      // The demo page's right column has no children, so check RightColumn with a body.
      expect(body).toBeNull();
      cleanIt({ withoutJsdom: true });
      const withBody = mount(<RightColumn title="Side"><p id="tall">x</p></RightColumn>);
      const b = withBody.querySelector<HTMLElement>("[data-aside-body]")!;
      for (const c of ["min-h-0", "flex-1", "overflow-y-auto", "overflow-x-hidden", "peer-checked:hidden"]) {
        expect(b.className.split(/\s+/)).toContain(c);
      }
    });
  });
});
