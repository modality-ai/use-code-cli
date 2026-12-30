import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { render, cleanIt } from "reshow-unit";
import { NAV_ITEMS, NavLinks, sectionHref } from "../nav-links";
import { ShellPathContext } from "../shell-path";
import "../../testing/clear-server-renderer-stamp";
import { inTurn } from "../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

describe("sectionHref", () => {
  it("sectionHref: a section's own pages, not its look-alikes", () => inTurn({
    "maps each section's own path and its sub-pages": () => {
      for (const item of NAV_ITEMS) {
        expect(sectionHref(item.href)).toBe(item.href);
        expect(sectionHref(item.href + "/x")).toBe(item.href);
      }
    },
    "singular detail paths belong to their plural section": () => {
      expect(sectionHref("/my/session/abc")).toBe("/my/sessions");
      expect(sectionHref("/my/sessions/new")).toBe("/my/sessions");
      expect(sectionHref("/my/project/%2Fw%2Ffoo")).toBe("/my/projects");
      expect(sectionHref("/my/project/%2Fw%2Ffoo/config")).toBe("/my/projects");
      expect(sectionHref("/my/schedule/sched_1")).toBe("/my/schedule");
    },
    "anything else has no section (no prefix look-alikes)": () => {
      expect(sectionHref("/")).toBeNull();
      expect(sectionHref("/my/addon")).toBeNull();
      expect(sectionHref("/my/trashcan")).toBeNull();
      expect(sectionHref("")).toBeNull();
    },
  }, tearDown));
});

const current = (c: Element) => [...c.querySelectorAll('[aria-current="page"]')].map((a) => a.textContent);

describe("NavLinks", () => {
  it("renders the Main nav with every item, no id and no rail classes of its own", () => {
    const r = render(<div><NavLinks pathname="/" /></div>);
    const nav = r.container.querySelector('nav[aria-label="Main"]')!;
    expect(nav).not.toBeNull();
    expect(nav.hasAttribute("id")).toBe(false);
    expect(nav.getAttribute("class")).toBeNull();
    expect(nav.querySelector("ul")?.getAttribute("class")).toBe("flex flex-col gap-1 max-lg:flex-row max-lg:gap-0.5");
    expect([...nav.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent])).toEqual(
      NAV_ITEMS.map((i) => [i.href, i.label]),
    );
    expect(current(r.container)).toEqual([]);
  });

  it("the section comes from the prop, else the shell, else none", () => inTurn({
    "marks the section from AppShell's ShellPathContext": () => {
      const r = render(
        <div>
          <ShellPathContext.Provider value="/my/session/abc">
            <NavLinks />
          </ShellPathContext.Provider>
        </div>,
      );
      expect(current(r.container)).toEqual(["Sessions"]);
      const a = r.container.querySelector('[aria-current="page"]')!;
      expect(a.getAttribute("class")).toContain("text-accent-collaboration font-semibold");
      const other = r.container.querySelector('a[href="/my/trash"]')!;
      expect(other.getAttribute("class")).toContain("text-text-muted");
      expect(other.hasAttribute("aria-current")).toBe(false);
    },
    "the pathname prop overrides the context": () => {
      const r = render(
        <div>
          <ShellPathContext.Provider value="/my/session/abc">
            <NavLinks pathname="/my/project/%2Fw%2Ffoo" />
          </ShellPathContext.Provider>
        </div>,
      );
      expect(current(r.container)).toEqual(["Projects"]);
    },
    "outside AppShell (no provider, no prop) nothing is marked": () => {
      const r = render(<div><NavLinks /></div>);
      expect(current(r.container)).toEqual([]);
    },
  }, tearDown));

  it("D1 phones: 44px links, 12px sides, 13px text; the current one a teal-soft pill; desktop classes kept", () => {
    const r = render(
      <div>
        <ShellPathContext.Provider value="/my/trash">
          <NavLinks />
        </ShellPathContext.Provider>
      </div>,
    );
    const links = [...r.container.querySelectorAll("a")];
    for (const a of links) {
      const cls = a.getAttribute("class")!.split(/\s+/);
      for (const c of ["max-lg:flex", "max-lg:h-11", "max-lg:items-center", "max-lg:px-3", "max-lg:text-[13px]", "max-lg:hover:no-underline"]) {
        expect(cls).toContain(c);
      }
      // Desktop unchanged.
      for (const c of ["block", "rounded-sm", "px-2", "py-1", "text-xs", "hover:underline"]) expect(cls).toContain(c);
    }
    const active = r.container.querySelector('[aria-current="page"]')!;
    expect(active.textContent).toBe("Trash");
    expect(active.getAttribute("class")).toContain("max-lg:bg-teal-soft");
    for (const a of links.filter((x) => x !== active)) expect(a.getAttribute("class")).not.toContain("bg-teal-soft");
  });
});
