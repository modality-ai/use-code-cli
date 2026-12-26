import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { act, render } from "reshow-unit";
import { RightColumn } from "../RightColumn";
import { SideBarColumn } from "../SideBarColumn";
import { phoneTargetClass } from "../../../../lib/web/column-controls";
import AddonRoute from "./addon-route";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { DESKTOP_CRUMBS, DESKTOP_LABEL } from "../../see-desktop/desktop-crumbs";

/**
 * T19 (D1 Q4 for the right column): collapsed on a phone, the right column is
 * one strip showing its title (truncated, full text in title=) with the
 * expand chevron at the right. The SAME title node is shown in both states by
 * index.css alone (no copy), so a breadcrumb title keeps one <nav>, and the
 * markup never depends on the collapse state (no hydration mismatch).
 */

afterEach(() => cleanup());

const CSS = readFileSync(new URL("../../../../styles/index.css", import.meta.url), "utf8");
const phone = CSS.slice(CSS.indexOf("@media (max-width: 63.98rem)"), CSS.indexOf("@media (prefers-reduced-motion"));
const desktop = CSS.slice(CSS.indexOf("@media (min-width: 64rem)"), CSS.indexOf("@media (max-width: 63.98rem)"));
const COLLAPSED = '[data-column="aside"]:has(> #addon-aside-toggle:checked)';
const rule = (sel: string) => {
  const i = phone.indexOf(sel + " {");
  expect(i).toBeGreaterThan(-1);
  return phone.slice(i, phone.indexOf("}", i));
};

describe("T19: the right column's collapsed phone strip keeps its title", () => {
  it("phones only: the collapsed column is one row whose header shows just the title, truncated", () => {
    expect(rule(COLLAPSED)).toContain("flex-direction: row");
    expect(rule(COLLAPSED)).toContain("align-items: center");
    const header = rule(`${COLLAPSED} > [data-aside-header]`);
    expect(header).toContain("display: block");
    expect(header).toContain("min-width: 0");
    expect(header).toContain("flex: 1 1 0%");
    // The open header row's bottom margin and its controls (maximize, collapse) go.
    expect(rule(`${COLLAPSED} > [data-aside-header] > div`)).toContain("margin-bottom: 0");
    expect(rule(`${COLLAPSED} [data-aside-controls]`)).toContain("display: none");
    const title = rule(`${COLLAPSED} [data-aside-title]`);
    for (const d of ["white-space: nowrap", "text-overflow: ellipsis", "overflow: hidden"]) expect(title).toContain(d);
    // The rail shrinks to the chevron at the right of the row.
    expect(rule(`${COLLAPSED} > [data-aside-rail]`)).toContain("width: auto");
    // lg+ unchanged: none of this is in the desktop block (the vertical rail has no title).
    expect(desktop).not.toContain("#addon-aside-toggle:checked) >");
  });

  it("the title node and the controls carry the hooks the rules target; a string title is its own title=", () => {
    const el = render(<AddonRoute />).container as HTMLElement;
    const aside = el.querySelector('[data-column="aside"]')!;
    expect(aside.querySelector(":scope > input#addon-aside-toggle")).not.toBeNull();
    const title = aside.querySelector(":scope > [data-aside-header] > div > [data-aside-title]")!;
    expect(title.textContent).toBe("Right");
    expect(title.getAttribute("title")).toBe("Right");
    const controls = aside.querySelector("[data-aside-header] [data-aside-controls]")!;
    expect(controls.querySelector('[aria-label="Collapse right panel"]')).not.toBeNull();
    expect(aside.querySelector(":scope > [data-aside-rail]")).not.toBeNull();
  });

  it("a breadcrumb title: one <nav> in the column, open and collapsed; title= is its visible label", async () => {
    const crumb = (
      <nav aria-label="Breadcrumb">
        <a href="/my">My</a> / <span>A very long desktop page name that cannot fit the strip</span>
      </nav>
    );
    const r = render(
      <React.StrictMode>
        <RightColumn title={crumb} titleText="A very long desktop page name that cannot fit the strip">
          <p>body</p>
        </RightColumn>
      </React.StrictMode>,
    );
    const el = r.container as HTMLElement;
    const aside = el.querySelector('[data-column="aside"]')!;
    const html = aside.innerHTML;
    expect(aside.querySelectorAll("nav")).toHaveLength(1);
    expect(aside.querySelector("[data-aside-title]")!.getAttribute("title")).toBe("A very long desktop page name that cannot fit the strip");
    const box = aside.querySelector<HTMLInputElement>("input#addon-aside-toggle")!;
    await act(() => void box.click());
    expect(box.checked).toBe(true);
    // Collapsing changes no markup: still one <nav>, no copy of the title.
    expect(aside.querySelectorAll("nav")).toHaveLength(1);
    expect(aside.querySelectorAll("[data-aside-title]")).toHaveLength(1);
    expect(aside.innerHTML).toBe(html);
  });

  it("T22: the collapsed phone strip is a fixed 50px, padding moved off the block axis, whatever the title's height", () => {
    // A breadcrumb title keeps its 44px tap target, so with p-3 the strip
    // was 70px on /my/see-desktop vs 50px on /my/addon. Now: min-height 50px
    // (border-box, the 1px borders included) and no vertical padding; the row
    // already centres the title and the chevron.
    const strip = rule(COLLAPSED);
    expect(strip).toContain("min-height: 50px");
    expect(strip).toContain("padding-block: 0");
    expect(strip).toContain("align-items: center");
    // Room enough: the 44px nav + 2px of border fits under 50px.
    expect(44 + 2).toBeLessThanOrEqual(50);
    expect(desktop).not.toContain("min-height: 50px");
  });

  it("T22: the breadcrumb title keeps its 44px tap target (min-h-11) inside the column", () => {
    const el = render(
      <RightColumn title={<Breadcrumb items={DESKTOP_CRUMBS} currentAs="span" returnFor="/my/see-desktop" compact />} titleText={DESKTOP_LABEL} />,
    ).container as HTMLElement;
    const nav = el.querySelector('[data-aside-title] nav[aria-label="Breadcrumb"]')!;
    expect(nav).toBeTruthy();
    expect(nav.getAttribute("class")!.split(/\s+/)).toContain("min-h-11");
    // Nothing in the collapsed rules shrinks it.
    expect(phone).not.toMatch(/data-aside-title\][^{]*\{[^}]*(?:min-height|height|max-height)/);
  });

  it("T24: the right column's controls get the left column's 44px phone tap target (one shared class set)", () => {
    expect(phoneTargetClass.split(" ")).toEqual(["max-lg:h-11", "max-lg:min-w-11", "max-lg:ring-inset"]);
    const right = render(<AddonRoute />).container as HTMLElement;
    const rightControls = [
      ...right.querySelectorAll<HTMLElement>('label[for="addon-aside-toggle"]'),
      right.querySelector<HTMLElement>("[data-expand-aside]")!,
    ];
    expect(rightControls).toHaveLength(3);
    for (const c of rightControls) for (const k of phoneTargetClass.split(" ")) expect(c.className.split(/\s+/)).toContain(k);
    // T36: the left column has no phone toggle any more (display:none below lg),
    // so the phone target class is the right column's alone.
    cleanup();
    const left = render(<SideBarColumn variant="page" title="Left">body</SideBarColumn>).container as HTMLElement;
    const leftToggles = [...left.querySelectorAll<HTMLElement>("[data-sidebar-toggle]")];
    expect(leftToggles.length).toBe(2);
    for (const c of leftToggles) for (const k of phoneTargetClass.split(" ")) expect(c.className.split(/\s+/)).not.toContain(k);
  });

  it("T24: with the 44px toggle the collapsed strip stays 50px and no taller than open", () => {
    // Collapsed: the strip has no block padding and a 50px floor; its tallest
    // item is now the 44px toggle (or the 44px breadcrumb): 44 + 2px border <= 50.
    const strip = rule(COLLAPSED);
    expect(strip).toContain("min-height: 50px");
    expect(strip).toContain("padding-block: 0");
    const collapsed = Math.max(50, 44 + 2);
    // Open: the 44px controls row + its mb-2 (8) + p-3 (12 + 12) + border (2).
    const open = 44 + 8 + 24 + 2;
    expect(collapsed).toBeLessThanOrEqual(open);
    const el = render(<AddonRoute />).container as HTMLElement;
    expect(el.querySelector('[data-aside-header] > div')!.className).toContain("mb-2");
    expect(el.querySelector('[data-column="aside"]')!.className.split(/\s+/)).toContain("p-3");
  });
});
