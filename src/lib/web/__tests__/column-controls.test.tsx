import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import { ColumnToggle, Icon, controlClass } from "../column-controls";
import { AsideToggle } from "../../../web/my/addon/AddonControls";
import { TOGGLE_ID } from "../../../web/my/addon/use-addon-resize";
import { useShellPath, ShellPathContext } from "../shell-path";
import "../../testing/clear-server-renderer-stamp";
import { inTurn } from "../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

const paths = (c: Element) => [...c.querySelectorAll("path")].map((p) => p.getAttribute("d"));

describe("column-controls (Phase 21 T1)", () => {
  it("Icon: the left pair mirrors the right one; both pairs turn vertical on phones", () => {
    // T21: below lg both columns stack, so the right pair turns too: 90° the
    // other way (its bar is on the right), which draws exactly the left
    // pair's phone icons: collapse = chevron up to a top bar, reopen = down.
    const r = render(<div><Icon name="collapse" /><Icon name="reopen" /></div>);
    expect(paths(r.container)).toEqual(["m4 3 3 3-3 3", "M9 3v6", "m6 3-3 3 3 3", "M9 3v6"]);
    for (const svg of r.container.querySelectorAll("svg")) expect(svg.getAttribute("class")).toBe("h-3 w-3 max-lg:-rotate-90");
    cleanIt({ withoutJsdom: true });
    // The other icons never turn.
    const m = render(<div><Icon name="maximize" /><Icon name="restore" /></div>);
    for (const svg of m.container.querySelectorAll("svg")) expect(svg.getAttribute("class")).toBe("h-3 w-3");
    cleanIt({ withoutJsdom: true });
    const l = render(<div><Icon name="collapse-left" /><Icon name="reopen-left" /></div>);
    expect(paths(l.container)).toEqual(["m8 3-3 3 3 3", "M3 3v6", "m5 3 3 3-3 3", "M3 3v6"]);
    for (const svg of l.container.querySelectorAll("svg")) {
      expect(svg.getAttribute("class")).toBe("h-3 w-3 max-lg:rotate-90");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("ColumnToggle: a keyboard-operable label for the given checkbox", async () => {
    let flips = 0;
    const r = render(
      <div>
        <input id="some-toggle" type="checkbox" onChange={() => flips++} />
        <ColumnToggle htmlFor="some-toggle" label="Collapse sidebar" toggle="collapse">
          <Icon name="collapse-left" />
        </ColumnToggle>
      </div>,
    );
    const label = r.container.querySelector("label")!;
    expect(label.getAttribute("for")).toBe("some-toggle");
    expect(label.getAttribute("role")).toBe("button");
    expect(label.getAttribute("tabindex")).toBe("0");
    expect(label.getAttribute("aria-label")).toBe("Collapse sidebar");
    expect(label.getAttribute("title")).toBe("Collapse sidebar");
    expect(label.getAttribute("data-sidebar-toggle")).toBe("collapse");
    expect(label.getAttribute("class")).toBe(controlClass);
    const KE = (label.ownerDocument.defaultView as any).KeyboardEvent;
    await act(() => void label.dispatchEvent(new KE("keydown", { key: "Enter", bubbles: true })));
    await act(() => void label.dispatchEvent(new KE("keydown", { key: " ", bubbles: true })));
    await act(() => void label.dispatchEvent(new KE("keydown", { key: "a", bubbles: true })));
    expect(flips).toBe(2);
    expect((r.container.querySelector("#some-toggle") as HTMLInputElement).checked).toBe(false);
  });

  it("ColumnToggle focusNext moves the focus to the named toggle, without scrolling", () => inTurn({
    "ColumnToggle focusNext: after the flip, focus moves to the named toggle in the same aside": async () => {
      const r = render(
        <div>
          <input id="sb" type="checkbox" />
          <aside>
            <ColumnToggle htmlFor="sb" label="Collapse sidebar" toggle="collapse" focusNext="reopen">c</ColumnToggle>
            <ColumnToggle htmlFor="sb" label="Expand sidebar" toggle="reopen" focusNext="collapse">r</ColumnToggle>
          </aside>
          <aside>
            <ColumnToggle htmlFor="sb" label="Expand sidebar" toggle="reopen">other</ColumnToggle>
          </aside>
        </div>,
      );
      const labels = [...r.container.querySelectorAll("label")] as HTMLElement[];
      const collapse = labels[0] as HTMLElement;
      const reopen = labels[1] as HTMLElement;
      const otherReopen = labels[2] as HTMLElement;
      const KE = (collapse.ownerDocument.defaultView as any).KeyboardEvent;
      collapse.focus();
      await act(() => void collapse.dispatchEvent(new KE("keydown", { key: "Enter", bubbles: true })), 50);
      expect((r.container.querySelector("#sb") as HTMLInputElement).checked).toBe(true);
      expect(collapse.ownerDocument.activeElement).toBe(reopen);
      expect(collapse.ownerDocument.activeElement).not.toBe(otherReopen);
      await act(() => void reopen.dispatchEvent(new KE("keydown", { key: "Enter", bubbles: true })), 50);
      expect((r.container.querySelector("#sb") as HTMLInputElement).checked).toBe(false);
      expect(collapse.ownerDocument.activeElement).toBe(collapse);
    },
    "ColumnToggle focusNext hands focus off with preventScroll (T10: the sticky phone column)": async () => {
      // Below lg the column is position: sticky. A plain focus() on a control in
      // it makes Chrome scroll to the column's in-flow spot: a toggle while
      // scrolled jumped the page to the top. Click and keyboard paths both.
      const r = render(
        <div>
          <input id="sb2" type="checkbox" />
          <aside>
            <ColumnToggle htmlFor="sb2" label="Collapse sidebar" toggle="collapse" focusNext="reopen">c</ColumnToggle>
            <ColumnToggle htmlFor="sb2" label="Expand sidebar" toggle="reopen" focusNext="collapse">r</ColumnToggle>
          </aside>
        </div>,
      );
      const [collapse, reopen] = [...r.container.querySelectorAll("label")] as HTMLElement[];
      const win = collapse!.ownerDocument.defaultView as any;
      const proto = win.HTMLElement.prototype;
      const original = Object.getOwnPropertyDescriptor(proto, "focus");
      const calls: Array<{ el: unknown; options: unknown }> = [];
      Object.defineProperty(proto, "focus", {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options?: FocusOptions) {
          calls.push({ el: this, options });
        },
      });
      try {
        await act(() => void collapse!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true })), 50);
        await act(() => void reopen!.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true })), 50);
      } finally {
        if (original) Object.defineProperty(proto, "focus", original);
        else delete proto.focus;
      }
      expect(calls).toEqual([
        { el: reopen, options: { preventScroll: true } },
        { el: collapse, options: { preventScroll: true } },
      ]);
    },
  }, tearDown));

  it("T14: a click toggles through the checkbox programmatically: never focuses it, flips it once (StrictMode)", async () => {
    // The label's own activation focuses the sr-only checkbox, and focusing it
    // scrolled the page to the checkbox's in-flow spot (350 -> 0 at 390).
    let flips = 0;
    const r = render(
      <React.StrictMode>
        <div>
          <input id="sb3" type="checkbox" onChange={() => flips++} />
          <aside>
            <ColumnToggle htmlFor="sb3" label="Collapse sidebar" toggle="collapse" focusNext="reopen">c</ColumnToggle>
            <ColumnToggle htmlFor="sb3" label="Expand sidebar" toggle="reopen" focusNext="collapse">r</ColumnToggle>
          </aside>
          {/* A toggle with no focusNext (AsideToggle-like) takes the same path. */}
          <ColumnToggle htmlFor="sb3" label="Plain">p</ColumnToggle>
        </div>
      </React.StrictMode>,
    );
    const [collapse, reopen, plain] = [...r.container.querySelectorAll("label")] as HTMLElement[];
    const box = r.container.querySelector("#sb3") as HTMLInputElement;
    const win = collapse!.ownerDocument.defaultView as any;
    const proto = win.HTMLElement.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "focus");
    const focused: Array<{ el: unknown; options: unknown }> = [];
    Object.defineProperty(proto, "focus", {
      configurable: true,
      writable: true,
      value(this: HTMLElement, options?: FocusOptions) {
        focused.push({ el: this, options });
      },
    });
    const click = (el: HTMLElement) => {
      const e = new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      el.dispatchEvent(e);
      return e;
    };
    let events: Event[] = [];
    try {
      await act(() => void events.push(click(collapse!)), 50);
      expect([box.checked, flips]).toEqual([true, 1]);
      await act(() => void events.push(click(reopen!)), 50);
      expect([box.checked, flips]).toEqual([false, 2]);
      await act(() => void events.push(click(plain!)), 50);
      expect([box.checked, flips]).toEqual([true, 3]);
    } finally {
      if (original) Object.defineProperty(proto, "focus", original);
      else delete proto.focus;
    }
    // The label's native activation (which focuses the checkbox) is cancelled.
    expect(events.map((e) => e.defaultPrevented)).toEqual([true, true, true]);
    expect(focused.some((f) => f.el === box)).toBe(false);
    // Only the handoffs, without scrolling.
    expect(focused).toEqual([
      { el: reopen, options: { preventScroll: true } },
      { el: collapse, options: { preventScroll: true } },
    ]);
  });

  it("T14: the hidden checkboxes are position: fixed, so even a pre-hydration label click can't scroll the page", async () => {
    const { HIDDEN_TOGGLE_STYLE } = await import("../sidebar-state");
    expect(HIDDEN_TOGGLE_STYLE).toEqual({ position: "fixed", top: 0, left: 0 });
    const { readFileSync } = await import("node:fs");
    const shell = readFileSync(new URL("../app-shell.tsx", import.meta.url), "utf8");
    const right = readFileSync(new URL("../../../web/my/addon/RightColumn.tsx", import.meta.url), "utf8");
    for (const src of [shell, right]) expect(src).toContain("style={HIDDEN_TOGGLE_STYLE}");
  });

  it("AsideToggle still targets addon's own checkbox, with no sidebar hooks", () => {
    const r = render(<div><AsideToggle label="Collapse right panel" toggle="collapse"><Icon name="collapse" /></AsideToggle></div>);
    const label = r.container.querySelector("label")!;
    expect(label.getAttribute("for")).toBe(TOGGLE_ID);
    expect(label.getAttribute("aria-label")).toBe("Collapse right panel");
    expect(label.hasAttribute("data-sidebar-toggle")).toBe(false);
    // T17: its own hook instead, for its focus handoff.
    expect(label.getAttribute("data-aside-toggle")).toBe("collapse");
  });
});

describe("shell-path", () => {
  function Show() {
    return <span data-path>{useShellPath() || "(none)"}</span>;
  }
  it("defaults to '' outside AppShell and reads the provided pathname", () => {
    // Bun runs every test file in one process: a server render elsewhere (the
    // runner's SSR tests) leaves its last provider value on the context
    // object, which a later client render outside any provider would read. A
    // browser never runs both renderers (see addon-route.tsx's
    // clearRendererStamp), so start from the declared default.
    const ctx = ShellPathContext as unknown as { _currentValue: string; _currentValue2: string };
    ctx._currentValue = "";
    ctx._currentValue2 = "";
    const a = render(<div><Show /></div>);
    expect(a.container.querySelector("[data-path]")?.textContent).toBe("(none)");
    cleanIt({ withoutJsdom: true });
    const b = render(<div><ShellPathContext.Provider value="/my/trash"><Show /></ShellPathContext.Provider></div>);
    expect(b.container.querySelector("[data-path]")?.textContent).toBe("/my/trash");
  });
});
