import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { render } from "reshow-unit";
import React from "react";
import AddonPage from "../page";

afterEach(() => cleanup());

/**
 * /my/addon is a shell: page.tsx returns the client root, which owns the
 * content columns (main, right) and both dividers; AppShell renders the nav
 * rail around it. Nothing from the session page appears here.
 */
const mount = (el: React.ReactElement) => render(el).container as HTMLElement;

describe("AddonPage", () => {
  it("renders the main and right columns", () => {
    const el = mount(<AddonPage />);
    expect(el.querySelector('main[data-column="main"]')).toBeTruthy();
    expect(el.querySelector('aside[data-column="aside"]')).toBeTruthy();
    // The nav rail is AppShell's job, not the page's.
    expect(el.querySelector('[data-column="nav"]')).toBeNull();
    expect(el.querySelector("#side-nav")).toBeNull();
  });

  it("keeps the right column hidden below lg (same breakpoint as the rail)", () => {
    const aside = mount(<AddonPage />).querySelector('[data-column="aside"]');
    expect(aside?.className).toContain("hidden");
    expect(aside?.className).toContain("lg:block");
  });

  it("fixes the right column and lets only it scroll from lg up", () => {
    const el = mount(<AddonPage />);
    const aside = el.querySelector('[data-column="aside"]');
    expect(aside?.className).toContain("lg:fixed");
    expect(aside?.className).toContain("lg:right-0");
    expect(aside?.className).toContain("lg:top-0");
    expect(aside?.className).toContain("lg:bottom-0");
    expect(aside?.className).toContain("overflow-y-auto");
    // Fixed at lg means out of flow: the shell reserves the column's width.
    expect(el.querySelector("[data-addon-shell]")?.className).toContain("lg:pr-[calc(var(--addon-aside-w)+1rem)]");
  });

  it("collapses the right column to a rail without client JavaScript", () => {
    const el = mount(<AddonPage />);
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
    // Checked narrows the aside to the rail instead of hiding it, and the
    // shell reserves only the rail's width.
    expect(aside?.className).toContain("has-checked:lg:w-11");
    expect(aside?.className).not.toContain("peer-checked:hidden");
    expect(el.querySelector("[data-aside-header]")?.className).toContain("peer-checked:hidden");
    expect(el.querySelector("[data-aside-rail]")?.className).toContain("peer-checked:flex");
    expect(el.querySelector("[data-addon-shell]")?.className).toContain("has-checked:lg:pr-[calc(2.75rem+1rem)]");
  });

  it("carries no session page content", () => {
    const el = mount(<AddonPage />);
    // No transcript, composer, switcher, statusbar or context bar.
    for (const sel of ["#message-window", "#chat-input", "#chat-send", "#session-switcher", "#session-state", "#context-bar"]) {
      expect(el.querySelector(sel)).toBeNull();
    }
    expect(el.querySelector("textarea")).toBeNull();
    expect(el.querySelector("form")).toBeNull();
    expect(el.textContent).not.toMatch(/Send a message/i);
    expect(el.textContent).not.toMatch(/transcript/i);
  });
});
