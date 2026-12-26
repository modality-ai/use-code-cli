import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { act, render } from "reshow-unit";
import { SideBarColumn } from "../SideBarColumn";
import { NavLinks } from "../../../../lib/web/nav-links";
import { ShellPathContext } from "../../../../lib/web/shell-path";
import AppShell from "../../../../lib/web/app-shell";

/**
 * D1 (phone sidebar redesign, Q1 = A; T36: Q4 = b): below lg every left column
 * is always open with no collapse control; the default nav row scrolls its
 * current link into view without moving the page, and a page's own column
 * keeps its (truncated) title.
 */

afterEach(() => cleanup());

describe("D1: a page column's long title", () => {
  const LONG = "Selector history for use-code-cli-1225-1545 (all tabs)";

  it("the one title (T36: the collapsed strip's copy is gone) truncates and carries the full text in title=", () => {
    const r = render(<div><SideBarColumn title={LONG}><p>x</p></SideBarColumn></div>);
    const header = r.container.querySelector("[data-sidebar-title]")!;
    expect(r.container.querySelector("[data-sidebar-rail] > div")).toBeNull();
    expect([...r.container.querySelectorAll("aside *")].filter((el) => el.children.length === 0 && el.textContent === LONG)).toEqual([header]);
    expect(header.getAttribute("title")).toBe(LONG);
    expect(header.getAttribute("class")).toContain("truncate");
    // The column itself is named by the title.
    expect(r.container.querySelector("aside")!.getAttribute("aria-label")).toBe(LONG);
  });

  it("a non-string title gets no title attribute (nothing to show on hover)", () => {
    const r = render(<div><SideBarColumn title={<b>Left</b>} label="Left"><p>x</p></SideBarColumn></div>);
    expect(r.container.querySelector("[data-sidebar-title]")!.hasAttribute("title")).toBe(false);
  });

  it("T36 (Q4 = b): a page column's toggles exist for desktop only: each is display:none below lg", () => {
    const r = render(<div><SideBarColumn title="Left"><p>x</p></SideBarColumn></div>);
    const toggles = [...r.container.querySelectorAll("[data-sidebar-toggle]")];
    expect(toggles.map((t) => t.getAttribute("data-sidebar-toggle"))).toEqual(["collapse", "reopen"]);
    for (const t of toggles) expect(t.closest(".max-lg\\:hidden")).not.toBeNull();
  });
});

describe("D1: the default nav row", () => {
  it("an untitled header (default or page) is hidden on phones, with no leftover divider or padding classes (T36)", () => {
    for (const el of [<SideBarColumn variant="default"><NavLinks /></SideBarColumn>, <SideBarColumn><p>x</p></SideBarColumn>]) {
      const r = render(<div>{el}</div>);
      const header = r.container.querySelector("[data-sidebar-header]")!.getAttribute("class")!.split(/\s+/);
      expect(header).toContain("max-lg:hidden");
      for (const c of ["max-lg:order-last", "max-lg:border-l", "max-lg:border-border", "max-lg:pl-1"]) expect(header).not.toContain(c);
      cleanup();
    }
  });

  it("the server render keeps the nav links with the collapsed cookie (CSS ignores it below lg)", () => {
    const html = renderToString(
      <AppShell themePath="my/trash" Component={() => <p>page</p>} props={{}} location="/my/trash" sidebarCollapsed />,
    );
    // The checkbox is checked (desktop still collapses), and the row's links are all there.
    expect(html).toMatch(/<input[^>]*id="sidebar-toggle"[^>]*checked/);
    expect(html).toMatch(/<aside[^>]*data-sidebar="default"/);
    expect(html).toContain('<nav aria-label="Main">');
    expect(html).toMatch(/<a href="\/my\/trash" aria-current="page"/);
  });
});

describe("D1/T16: the current link is revealed (not centred) by the row's scrollLeft", () => {
  /**
   * Layout stubs on the prototype (happy-dom has no layout): the row shows
   * 345px of 700px; links are 100px apart, so the content x of link i is 100*i.
   * Restored by descriptor afterwards.
   */
  function stubLayout(win: any) {
    const proto = win.HTMLElement.prototype;
    const names = ["scrollWidth", "clientWidth", "getBoundingClientRect", "focus", "scrollIntoView"] as const;
    const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(proto, n)] as const);
    const calls: string[] = [];
    const isRow = (el: HTMLElement) => el.hasAttribute("data-sidebar-body");
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get(this: HTMLElement) { return isRow(this) ? 700 : 0; } });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get(this: HTMLElement) { return isRow(this) ? 345 : 0; } });
    Object.defineProperty(proto, "getBoundingClientRect", {
      configurable: true,
      value(this: HTMLElement) {
        if (isRow(this)) return { left: 10, width: 345, top: 0, bottom: 48, right: 355, height: 48 };
        const row = this.closest("[data-sidebar-body]") as HTMLElement | null;
        const links = row ? [...row.querySelectorAll("a")] : [];
        const i = links.indexOf(this as HTMLAnchorElement);
        const left = 10 + 100 * Math.max(0, i) - (row?.scrollLeft ?? 0);
        return { left, width: 100, top: 2, bottom: 46, right: left + 100, height: 44 };
      },
    });
    Object.defineProperty(proto, "focus", { configurable: true, writable: true, value() { calls.push("focus"); } });
    Object.defineProperty(proto, "scrollIntoView", { configurable: true, writable: true, value() { calls.push("scrollIntoView"); } });
    return {
      calls,
      restore() {
        for (const [n, d] of saved) {
          if (d) Object.defineProperty(proto, n, d);
          else delete proto[n];
        }
      },
    };
  }

  // A class, not a hook: build-client rejects src/web files that call hooks
  // outside the client graph, tests included.
  let setPath: (p: string) => void = () => {};
  class Shell extends React.Component<{ initial: string }, { path: string }> {
    state = { path: this.props.initial };
    componentDidMount() {
      setPath = (path) => this.setState({ path });
    }
    render() {
      return (
        <ShellPathContext.Provider value={this.state.path}>
          <SideBarColumn variant="default">
            <NavLinks />
          </SideBarColumn>
        </ShellPathContext.Provider>
      );
    }
  }

  it("a fresh load where the current link already fits leaves the row at 0 (T16: Schedule at 390)", async () => {
    render(<div />);
    cleanup();
    const win = (globalThis as any).window;
    const layout = stubLayout(win);
    try {
      const r = render(<Shell initial="/my/schedule" />);
      await act();
      const row = r.container.querySelector("[data-sidebar-body]") as HTMLElement;
      // Schedule (x 200..300) is visible with the 24px margin: no scroll, Sessions stays whole.
      expect(row.scrollLeft).toBe(0);
      expect(row.getAttribute("data-fade")).toBe("end");
      expect(layout.calls).toEqual([]);
    } finally {
      layout.restore();
    }
  });

  it("reveals the current link on mount and on each page swap, only as far as needed; no focus(), no scrollIntoView, no page scroll", async () => {
    // A first render creates the DOM globals (happy-dom) the stubs patch.
    render(<div />);
    cleanup();
    const win = (globalThis as any).window;
    const layout = stubLayout(win);
    const pageScrolls: unknown[] = [];
    const scrollTo = win.scrollTo;
    win.scrollTo = (...a: unknown[]) => void pageScrolls.push(a);
    try {
      const r = render(<Shell initial="/my/trash" />);
      await act();
      const row = r.container.querySelector("[data-sidebar-body]") as HTMLElement;
      // Trash is the 7th link (x 600..700): revealed at the row end (clamped to 700 - 345).
      expect(row.scrollLeft).toBe(355);
      // The fade follows the new position: the start is cut now.
      expect(row.getAttribute("data-fade")).toBe("start");
      // Uploads (x 400..500) is already visible at 355 (355 + 24 <= 400, 500 + 24 <= 700): no move.
      await act(() => setPath("/my/uploads"));
      expect(row.scrollLeft).toBe(355);
      // Notifications (x 300) is under the start fade: revealed with the margin, 300 - 24.
      await act(() => setPath("/my/notifications"));
      expect(row.scrollLeft).toBe(276);
      expect(row.getAttribute("data-fade")).toBe("both");
      // Sessions (x 0) clamps at the start.
      await act(() => setPath("/my/session/abc"));
      expect(row.scrollLeft).toBe(0);
      expect(row.getAttribute("data-fade")).toBe("end");
      expect(layout.calls).toEqual([]);
      expect(pageScrolls).toEqual([]);
    } finally {
      win.scrollTo = scrollTo;
      layout.restore();
    }
  });

  it("a page column's body is never scrolled sideways by it", async () => {
    render(<div />);
    cleanup();
    const win = (globalThis as any).window;
    const layout = stubLayout(win);
    try {
      const r = render(
        <ShellPathContext.Provider value="/my/trash">
          <SideBarColumn title="Left">
            <NavLinks />
          </SideBarColumn>
        </ShellPathContext.Provider>,
      );
      await act();
      expect((r.container.querySelector("[data-sidebar-body]") as HTMLElement).scrollLeft).toBe(0);
    } finally {
      layout.restore();
    }
  });
});
