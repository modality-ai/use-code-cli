import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import { render } from "reshow-unit";
import { SideBarColumn } from "../SideBarColumn";
import { SIDEBAR, SIDEBAR_WIDTH_KEY } from "../../../../lib/web/sidebar-resize";
import { isolateDom } from "../../../../lib/testing/isolate-dom";

/**
 * AppShell's default column stays mounted (hidden) beside a page's own one.
 * Both drive the one --sidebar-w, so they must agree on it: a width set
 * through one handle is where the other starts, and a re-fit by the hidden
 * one never puts an old width back.
 */
isolateDom({ url: "http://localhost/my/addon" });

const restore: Array<() => void> = [];
const stub = (obj: object, key: string, desc: PropertyDescriptor) => {
  const prev = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { configurable: true, ...desc });
  restore.push(() => (prev ? Object.defineProperty(obj, key, prev) : delete (obj as Record<string, unknown>)[key]));
};

let viewport = 1400;
beforeEach(() => {
  viewport = 1400;
  stub(document.documentElement, "clientWidth", { get: () => viewport });
  stub(window, "innerWidth", { get: () => viewport });
});
afterEach(() => {
  cleanup();
  for (const undo of restore.splice(0).reverse()) undo();
  window.localStorage?.clear();
  document.documentElement.style.removeProperty(SIDEBAR.var);
  document.body.style.paddingRight = "";
});

const applied = () => document.documentElement.style.getPropertyValue(SIDEBAR.var);
const handle = (el: Element, variant: "default" | "page") =>
  el.querySelector<HTMLElement>(`[data-sidebar="${variant}"] [data-sidebar-resize]`)!;
const drag = (el: HTMLElement, from: number, to: number) => {
  fireEvent.pointerDown(el, { clientX: from, pointerId: 1 });
  fireEvent.pointerMove(window, { clientX: to });
  fireEvent.pointerUp(window, { clientX: to });
};
const resize = (width: number) => {
  viewport = width;
  fireEvent(window, new window.Event("resize"));
};
const App = ({ own }: { own: boolean }) => (
  <div>
    <SideBarColumn variant="default" />
    {own && <SideBarColumn title="Left" />}
  </div>
);

describe("two left columns mounted at once share one width", () => {
  it("after leaving the page that was resized, the default column starts from the width shown", () => {
    const r = render(<App own />);
    drag(handle(r.container, "page"), 112, 200);
    expect(applied()).toBe("200px");
    r.rerender(<App own={false} />);
    fireEvent.keyDown(handle(r.container, "default"), { key: "ArrowRight" });
    expect(applied()).toBe("208px");
  });

  it("a window that shrinks and grows back returns to the width chosen on the page's column", () => {
    const r = render(<App own />);
    drag(handle(r.container, "page"), 112, 300);
    resize(1024);
    expect(applied()).toBe("300px");
    document.body.style.paddingRight = "500px";
    resize(1030); // 1030 - 500 - 320 = 210 left for the column
    expect(applied()).toBe("210px");
    expect(handle(r.container, "page").getAttribute("aria-valuenow")).toBe("210");
    document.body.style.paddingRight = "";
    resize(1400);
    expect(applied()).toBe("300px");
    expect(handle(r.container, "page").getAttribute("aria-valuenow")).toBe("300");
  });

  it("the hidden column's re-fit leaves a drag on the page's column alone", () => {
    document.body.style.paddingRight = "980px"; // 1400 - 980 - 320 = 100 for the column
    const r = render(<App own />);
    resize(1400);
    expect(applied()).toBe("100px");
    document.body.style.paddingRight = "";
    const page = handle(r.container, "page");
    fireEvent.pointerDown(page, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 250 });
    expect(applied()).toBe("250px");
    fireEvent.pointerUp(window, { clientX: 250 });
    expect(applied()).toBe("250px");
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("250");
  });
});

describe("an arrow key that changes nothing keeps the chosen width", () => {
  it("at the limit of a narrowed window, ArrowRight does not save the narrowed width", () => {
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "300");
    const r = render(<App own={false} />);
    document.body.style.paddingRight = "500px";
    resize(1030);
    expect(applied()).toBe("210px");
    fireEvent.keyDown(handle(r.container, "default"), { key: "ArrowRight" });
    expect(applied()).toBe("210px");
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("300");
    document.body.style.paddingRight = "";
    resize(1400);
    expect(applied()).toBe("300px");
  });
});
