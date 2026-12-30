import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import { herePath, originOf, recordNavigation, resetReturnPointForTests } from "../../../../../lib/web/return-point";
import ScheduleAddPage, { SCHEDULE_ADD_CRUMBS, SCHEDULE_ADD_LABEL } from "../ScheduleAddPage.client";
import { named } from "../../../../../lib/__tests__/named-cases";

const PROJECT = "/repo/use-code-cli";
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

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
  cleanIt({ withoutJsdom: true });
  if (saved) Object.defineProperty(g, "sessionStorage", saved);
  else delete g.sessionStorage;
  resetReturnPointForTests();
});

const mount = async () => {
  let result!: ReturnType<typeof render>;
  await act(() => {
    result = render(<ScheduleAddPage date="2026-12-25" project={PROJECT} navigate={() => {}} />);
  });
  return result;
};
const nav = (c: HTMLElement) => c.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
/** Visible words only: the separator and the phone's back chevron are decoration. */
const words = (el: Element | null) => (el?.textContent ?? "").replace(/[\/‹]/g, "").trim();

describe("/my/schedule/add breadcrumb (Phase 20 §2)", () => {
  it("Schedule · Add schedule item, its label for the way back, and the way back itself", async () => {
    await named("trail: Schedule · Add schedule item, the current item is the h1", async () => {
      expect(SCHEDULE_ADD_CRUMBS).toEqual([{ label: "Schedule", href: "/my/schedule" }, { label: "Add schedule item" }]);
      const { container } = await mount();
      const n = nav(container);
      expect([...n.querySelectorAll("li")].map(words)).toEqual(["Schedule", "Add schedule item"]);
      expect(words(n.querySelector('a[href="/my/schedule"]'))).toBe("Schedule");
      const current = n.querySelector('[aria-current="page"]')!;
      expect(current.tagName).toBe("H1");
      expect(current.textContent).toBe("Add schedule item");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("passes returnFor: the way-back layout (44px row) is on", async () => {
      const { container } = await mount();
      expect(nav(container).className).toContain("min-h-11");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("registers \"Add schedule item\" as its human label for the way back", async () => {
      await mount();
      const here = herePath("/my/schedule/add?project=%2Frepo%2Fuse-code-cli");
      await waitFor(() => {
        recordNavigation(here, "/my/elsewhere");
        expect(originOf("/my/elsewhere")?.label).toBe(SCHEDULE_ADD_LABEL);
      });
      expect(SCHEDULE_ADD_LABEL).toBe("Add schedule item");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("the way back: from Sessions (outside the trail) shows the Back chip", async () => {
      const here = herePath("/my/schedule/add?project=%2Frepo%2Fuse-code-cli");
      recordNavigation("/my/sessions", here);
      const { container } = await mount();
      await waitFor(() => {
        expect(container.querySelector("[data-crumb-chip]")?.getAttribute("href")).toBe("/my/sessions");
      });
    });
  });

  it("'Choose another project' is a plain forward link under the trail, no arrow", async () => {
    const { container } = await mount();
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent?.includes("Choose another project"))!;
    expect(link.textContent!.trim()).toBe("Choose another project");
    expect(link.textContent).not.toContain("←");
    expect(link.getAttribute("href")).toContain("/my/projects?from=");
    expect(nav(container).compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
