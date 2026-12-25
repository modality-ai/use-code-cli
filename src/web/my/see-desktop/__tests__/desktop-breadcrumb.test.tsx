import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render, waitFor } from "reshow-unit";
import { herePath, originOf, recordNavigation, resetReturnPointForTests } from "../../../../lib/web/return-point";
import { DesktopCrumb } from "../DesktopCrumb.client";
import { DESKTOP_CRUMBS, DESKTOP_LABEL } from "../desktop-crumbs";

// In-memory sessionStorage (never the real one), as return-point's own tests do.
const g = globalThis as any;
let saved: PropertyDescriptor | undefined;
beforeEach(() => {
  saved = Object.getOwnPropertyDescriptor(g, "sessionStorage");
  const data = new Map<string, string>();
  const fake = {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
  Object.defineProperty(g, "sessionStorage", { configurable: true, writable: true, value: fake });
  resetReturnPointForTests();
});
afterEach(() => {
  cleanup();
  if (saved) Object.defineProperty(g, "sessionStorage", saved);
  else delete g.sessionStorage;
  resetReturnPointForTests();
});

const mount = async () => {
  let result!: ReturnType<typeof render>;
  await act(() => {
    result = render(<DesktopCrumb />);
  });
  return result;
};
const nav = (c: HTMLElement) => c.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
/** Visible words only: the separator and the phone's back chevron are decoration. */
const words = (el: Element | null) => (el?.textContent ?? "").replace(/[\/‹]/g, "").trim();

describe("/my/see-desktop breadcrumb (Phase 20 §2)", () => {
  it("trail: Home · Desktop, the current item is a span (no h1)", async () => {
    expect(DESKTOP_CRUMBS).toEqual([{ label: "Home", href: "/" }, { label: "Desktop" }]);
    const { container } = await mount();
    const n = nav(container);
    expect([...n.querySelectorAll("li")].map(words)).toEqual(["Home", "Desktop"]);
    expect(words(n.querySelector('a[href="/"]'))).toBe("Home");
    const current = n.querySelector('[aria-current="page"]')!;
    expect(current.tagName).toBe("SPAN");
    expect(current.textContent).toBe("Desktop");
  });

  it("passes returnFor: the way-back layout (44px row) is on", async () => {
    const { container } = await mount();
    expect(nav(container).className).toContain("min-h-11");
  });

  it("registers \"Desktop\" as its human label for the way back", async () => {
    await mount();
    const here = herePath("/my/see-desktop");
    await waitFor(() => {
      recordNavigation(here, "/my/elsewhere");
      expect(originOf("/my/elsewhere")?.label).toBe(DESKTOP_LABEL);
    });
    expect(DESKTOP_LABEL).toBe("Desktop");
  });

  it("the way back: from Sessions shows the Back chip", async () => {
    const here = herePath("/my/see-desktop");
    recordNavigation("/my/sessions", here);
    const { container } = await mount();
    await waitFor(() => {
      expect(container.querySelector("[data-crumb-chip]")?.getAttribute("href")).toBe("/my/sessions");
    });
  });
});
