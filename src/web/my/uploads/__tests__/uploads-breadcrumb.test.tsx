import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render, waitFor } from "reshow-unit";
import { herePath, originOf, recordNavigation, resetReturnPointForTests } from "../../../../lib/web/return-point";
import UploadsApp, { UPLOADS_CRUMBS, UPLOADS_LABEL } from "../UploadsApp.client";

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
    result = render(<UploadsApp />);
  });
  return result;
};
const nav = (c: HTMLElement) => c.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
/** Visible words only: the separator and the phone's back chevron are decoration. */
const words = (el: Element | null) => (el?.textContent ?? "").replace(/[\/‹]/g, "").trim();

describe("/my/uploads breadcrumb (Phase 20 §2)", () => {
  it("trail: Home · Uploads, the current item is the h1", async () => {
    expect(UPLOADS_CRUMBS).toEqual([{ label: "Home", href: "/" }, { label: "Uploads" }]);
    const { container } = await mount();
    const n = nav(container);
    expect([...n.querySelectorAll("li")].map(words)).toEqual(["Home", "Uploads"]);
    expect(words(n.querySelector('a[href="/"]'))).toBe("Home");
    const current = n.querySelector('[aria-current="page"]')!;
    expect(current.tagName).toBe("H1");
    expect(current.textContent).toBe("Uploads");
  });

  it("passes returnFor: the way-back layout (44px row) is on", async () => {
    const { container } = await mount();
    expect(nav(container).className).toContain("min-h-11");
  });

  it("registers \"Uploads\" as its human label for the way back", async () => {
    await mount();
    const here = herePath("/my/uploads");
    await waitFor(() => {
      recordNavigation(here, "/my/elsewhere");
      expect(originOf("/my/elsewhere")?.label).toBe(UPLOADS_LABEL);
    });
    expect(UPLOADS_LABEL).toBe("Uploads");
  });

  it("the way back: from Sessions (outside the trail) shows the Back chip", async () => {
    const here = herePath("/my/uploads");
    recordNavigation("/my/sessions", here);
    const { container } = await mount();
    await waitFor(() => {
      expect(container.querySelector("[data-crumb-chip]")?.getAttribute("href")).toBe("/my/sessions");
    });
  });
});
