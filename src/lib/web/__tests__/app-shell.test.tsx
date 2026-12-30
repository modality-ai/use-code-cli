import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import React, { useEffect } from "react";
import AppShell, { isShellPath, navigateTo } from "../app-shell";
import { originOf, resetReturnPointForTests, takeRestore, useReturnPoint } from "../return-point";
import { installFakeSessionStorage } from "../../testing/fake-session-storage";
import "../../testing/clear-server-renderer-stamp";
import { inTurn } from "../../__tests__/named-cases";

const ORIGIN = "http://localhost:3000";
const tmp = mkdtempSync(join(process.cwd(), ".tmp-app-shell-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let mounts: string[] = [];
function Item({ id }: { id: string }) {
  useEffect(() => {
    mounts.push(id);
  }, []);
  return <p data-item={id}>item {id}</p>;
}

type PageJson = Record<string, unknown>;
let pages: Record<string, PageJson | { status: number }> = {};
let requests: Array<{ url: string; accept: string | null }> = [];
let originalFetch: typeof fetch;
let reloads = 0;

const win = () => (globalThis as any).window;

const setUp = () => {
  if (!win()) {
    render(<div />);
    cleanIt({ withoutJsdom: true });
  }
  win().happyDOM.setURL(ORIGIN + "/my/items/1");
  mounts = [];
  pages = {};
  requests = [];
  reloads = 0;
  originalFetch = globalThis.fetch;
  globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url), ORIGIN);
    requests.push({ url: u.pathname + u.search, accept: new Headers(init?.headers).get("Accept") });
    const page = pages[u.pathname];
    const status = page && "status" in page ? (page.status as number) : page ? 200 : 404;
    return new Response(page && !("status" in page) ? JSON.stringify(page) : "{}", { status });
  }) as unknown as typeof fetch;
  win().location.reload = () => {
    reloads++;
  };
};
beforeEach(setUp);

const tearDown = () => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
  win().happyDOM.setURL("about:blank");
};
afterEach(tearDown);

const clickLink = async (href: string, init: MouseEventInit = {}) => {
  const a = document.createElement("a");
  a.href = href;
  document.body.appendChild(a);
  const event = new (win().MouseEvent)("click", { bubbles: true, cancelable: true, button: 0, ...init });
  await act(() => {
    a.dispatchEvent(event);
  }, 30);
  a.remove();
  return event;
};

const mountShell = async () => {
  const utils = render(
    <AppShell themePath="my/items/[id]" Component={Item} props={{ id: "1" }} location="/my/items/1" />,
  );
  await act(() => {}, 10);
  return utils;
};

describe("isShellPath", () => {
  it("covers app pages but not API routes or other areas", () => {
    expect(isShellPath("/my/sessions")).toBe(true);
    expect(isShellPath("/my/session/abc")).toBe(true);
    expect(isShellPath("/my/api/sessions")).toBe(false);
    expect(isShellPath("/login")).toBe(false);
    expect(isShellPath("/")).toBe(false);
  });
});

describe("AppShell", () => {
  it("renders the initial page with its props", async () => {
    const { container } = await mountShell();
    expect(container.querySelector("[data-item]")?.getAttribute("data-item")).toBe("1");
  });

  it("swaps a same-route page in place on a link click: JSON fetch, pushState, title, remount", async () => {
    pages["/my/items/2"] = {
      themePath: "my/items/[id]",
      entry: null,
      props: { id: "2" },
      title: "my/items/2",
      currentLocation: "/my/items/2",
    };
    const { container } = await mountShell();
    const event = await clickLink("/my/items/2");
    expect(event.defaultPrevented).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.startsWith("/my/items/2")).toBe(true);
    expect(requests[0]!.accept).toBe("application/json");
    expect(win().location.pathname).toBe("/my/items/2");
    expect(document.title).toBe("my/items/2");
    expect(container.querySelector("[data-item]")?.getAttribute("data-item")).toBe("2");
    expect(mounts).toEqual(["1", "2"]);
    expect(reloads).toBe(0);
  });

  it("loads another route's bundle on first visit, then renders it", async () => {
    const entry = join(tmp, "other-route.tsx");
    writeFileSync(
      entry,
      // As a built route wrapper: it re-exports its build's token (same build here).
      `import React from "react";\n` +
        `export { SHELL_BUILD as __shellBuild__ } from ${JSON.stringify(join(import.meta.dir, "..", "shell-build.ts"))};\n` +
        `export default function Other({ msg }: { msg: string }) { return <h2 data-other="">{msg}</h2>; }\n`,
    );
    pages["/my/other"] = { themePath: "my/other", entry, props: { msg: "hello" }, title: "my/other", currentLocation: "/my/other" };
    const { container } = await mountShell();
    await clickLink("/my/other");
    await act(() => {}, 100);
    expect(container.querySelector("[data-other]")?.textContent).toBe("hello");
    expect(container.querySelector("[data-item]")).toBeNull();
  });

  it("falls back to a full load for another build's bundle or a page it cannot render", () => inTurn({
    "falls back to a full load when the route bundle comes from another build (S3c)": async () => {
      // The dist was rebuilt while this page was open: the server now names the
      // new build's entry, whose shared chunk (React, AppShell, the hydrate
      // guard) is a different copy. Mixing it into this tree hydrated #root a
      // second time against the old page's DOM; a full load is the only safe move.
      const entry = join(tmp, "other-build-route.tsx");
      writeFileSync(
        entry,
        `import React from "react";\n` +
          `export const __shellBuild__ = Object.freeze({});\n` +
          `export default function Fresh() { return <h2 data-fresh="">fresh</h2>; }\n`,
      );
      pages["/my/fresh"] = { themePath: "my/fresh", entry, props: {}, title: "my/fresh", currentLocation: "/my/fresh" };
      const { container } = await mountShell();
      await clickLink("/my/fresh");
      await act(() => {}, 100);
      expect(reloads).toBe(1);
      expect(container.querySelector("[data-fresh]")).toBeNull();
      // The reload lands on the target: its URL was pushed before the fetch.
      expect(win().location.pathname).toBe("/my/fresh");
    },
    "falls back to a full load when the page cannot be rendered client-side": async () => {
      pages["/my/static"] = { themePath: null, entry: null, props: {}, title: "my/static" };
      pages["/my/broken"] = { status: 500 };
      await mountShell();
      await clickLink("/my/static");
      expect(reloads).toBe(1);
      await clickLink("/my/broken");
      expect(reloads).toBe(2);
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("leaves modified clicks and non-app links to the browser", async () => {
    await mountShell();
    const meta = await clickLink("/my/items/2", { metaKey: true });
    const api = await clickLink("/my/api/sessions");
    api.preventDefault();
    expect(meta.defaultPrevented).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("navigateTo goes through the mounted shell", async () => {
    pages["/my/items/3"] = { themePath: "my/items/[id]", props: { id: "3" }, title: "my/items/3", currentLocation: "/my/items/3" };
    const { container } = await mountShell();
    await act(() => navigateTo("/my/items/3"), 30);
    expect(container.querySelector("[data-item]")?.getAttribute("data-item")).toBe("3");
    expect(win().location.pathname).toBe("/my/items/3");
  });

  it("restore to bottom: skips the scroll to the top, once, and only for its own swap", () => inTurn({
    "a page that asked to restore to bottom skips the swap's scrollTo(0) (no flash of the top)": async () => {
      const scrolls: Array<[number, number]> = [];
      const originalScrollTo = win().scrollTo;
      win().scrollTo = (x: number, y: number) => { scrolls.push([x, y]); };
      try {
        pages["/my/items/3"] = { themePath: "my/items/[id]", props: { id: "3" }, currentLocation: "/my/items/3" };
        await mountShell();
        // The transcript page asks for the bottom while navigating; the shell
        // then leaves the scroll position to that page instead of resetting it.
        await act(() => navigateTo("/my/items/3", { restoreToBottom: true }), 30);
        expect(win().location.pathname).toBe("/my/items/3");
        expect(scrolls).toEqual([]);
      } finally {
        win().scrollTo = originalScrollTo;
      }
    },
    "the restore intent is one-shot and off by default (a normal swap still starts at the top)": async () => {
      const scrolls: Array<[number, number]> = [];
      const originalScrollTo = win().scrollTo;
      win().scrollTo = (x: number, y: number) => { scrolls.push([x, y]); };
      try {
        pages["/my/items/3"] = { themePath: "my/items/[id]", props: { id: "3" }, currentLocation: "/my/items/3" };
        await mountShell();
        await act(() => navigateTo("/my/items/3"), 30);
        expect(scrolls).toEqual([[0, 0]]);
      } finally {
        win().scrollTo = originalScrollTo;
      }
    },
    "a restore-to-bottom request for the page already shown does not leak into the next swap": async () => {
      const scrolls: Array<[number, number]> = [];
      const originalScrollTo = win().scrollTo;
      win().scrollTo = (x: number, y: number) => { scrolls.push([x, y]); };
      try {
        pages["/my/items/3"] = { themePath: "my/items/[id]", props: { id: "3" }, currentLocation: "/my/items/3" };
        await mountShell();
        // Clicking the session chip of the session already shown: no swap happens,
        // so the request must not stay pending for the next, unrelated page.
        await act(() => navigateTo("/my/items/1", { restoreToBottom: true }), 30);
        await act(() => navigateTo("/my/items/3"), 30);
        expect(win().location.pathname).toBe("/my/items/3");
        expect(scrolls).toEqual([[0, 0]]);
      } finally {
        win().scrollTo = originalScrollTo;
      }
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("a return restores its scroll after the new page has mounted (never clamped by the old one)", async () => {
    const scrolls: Array<[number, number, boolean]> = [];
    const originalScrollTo = win().scrollTo;
    const storage = installFakeSessionStorage();
    try {
      pages["/my/items/3"] = { themePath: "my/items/[id]", props: { id: "3" }, currentLocation: "/my/items/3" };
      const { container } = await mountShell();
      win().scrollTo = (x: number, y: number) => {
        scrolls.push([x, y, !!container.querySelector('[data-item="3"]')]);
      };
      const now = Date.now();
      storage.data.set(
        "ucc:return:v1",
        JSON.stringify({ records: {}, snapshots: { "/my/items/3": { scrollY: 480, at: now } }, mark: { path: "/my/items/3", at: now } }),
      );
      await act(() => navigateTo("/my/items/3"), 30);
      expect(scrolls).toEqual([
        [0, 0, false],
        [0, 480, true],
      ]);
    } finally {
      win().scrollTo = originalScrollTo;
      storage.restore();
    }
  });

  it("navigating to the page already shown is a no-op: no fetch, no scroll, no remount", async () => {
    const scrolls: Array<[number, number]> = [];
    const originalScrollTo = win().scrollTo;
    win().scrollTo = (x: number, y: number) => { scrolls.push([x, y]); };
    try {
      await mountShell();
      // Pressing the session switcher again while already on that session.
      await act(() => navigateTo("/my/items/1"), 30);

      expect(requests).toHaveLength(0);
      expect(scrolls).toEqual([]);
      expect(mounts).toEqual(["1"]);
      expect(win().location.pathname).toBe("/my/items/1");
    } finally {
      win().scrollTo = originalScrollTo;
    }
  });
});

describe("AppShell records the way back (Phase 20)", () => {
  // A fake sessionStorage per case, never the real one; restored by descriptor.
  const g = globalThis as any;
  let saved: PropertyDescriptor | undefined;
  const setUp2 = () => {
    saved = Object.getOwnPropertyDescriptor(g, "sessionStorage");
    const data = new Map<string, string>();
    Object.defineProperty(g, "sessionStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
        setItem: (k: string, v: string) => void data.set(k, String(v)),
        removeItem: (k: string) => void data.delete(k),
      },
    });
    resetReturnPointForTests();
    for (const id of ["1", "2", "3"]) {
      pages[`/my/items/${id}`] = { themePath: "my/items/[id]", props: { id }, title: `my/items/${id}`, currentLocation: `/my/items/${id}` };
    }
  };
  beforeEach(setUp2);
  const tearDown2 = () => {
    if (saved) Object.defineProperty(g, "sessionStorage", saved);
    else delete g.sessionStorage;
    resetReturnPointForTests();
  };
  afterEach(tearDown2);

  it("what counts as leaving: a shell link, not a modified, API or cancelled click", () => inTurn({
    "a shell link click records the current page as where the target came from": async () => {
      await mountShell();
      await clickLink("/my/items/2");
      expect(originOf("/my/items/2")).toMatchObject({ from: "/my/items/1" });
    },
    "a modified click, an API link or a cancelled click records nothing": async () => {
      await mountShell();
      await clickLink("/my/items/2", { metaKey: true });
      const api = await clickLink("/my/api/sessions");
      api.preventDefault();
      expect(originOf("/my/items/2")).toBeNull();
      expect(originOf("/my/api/sessions")).toBeNull();
      // A React handler that cancels the click (e.g. the strip's "already shown" chip).
      const a = document.createElement("a");
      a.href = "/my/items/3";
      a.addEventListener("click", (e) => e.preventDefault());
      document.body.appendChild(a);
      await act(() => {
        a.dispatchEvent(new (win().MouseEvent)("click", { bubbles: true, cancelable: true, button: 0 }));
      }, 30);
      a.remove();
      expect(originOf("/my/items/3")).toBeNull();
    },
  }, async () => { await tearDown2(); await tearDown(); await setUp(); await setUp2(); }));

  it("navigateTo records too; the page already shown records nothing", async () => {
    await mountShell();
    await act(() => navigateTo("/my/items/1"), 10);
    expect(originOf("/my/items/1")).toBeNull();
    await act(() => navigateTo("/my/items/3"), 30);
    expect(originOf("/my/items/3")).toMatchObject({ from: "/my/items/1" });
  });

  it("browser Back marks a return for the page it lands on; a plain link click does not", async () => {
    await mountShell();
    await clickLink("/my/items/2");
    // Forward move: no return mark, so the target starts fresh.
    expect(takeRestore("/my/items/2")).toBeNull();
    await act(() => {
      win().happyDOM.setURL(ORIGIN + "/my/items/1");
      win().dispatchEvent(new (win().PopStateEvent)("popstate"));
    }, 30);
    expect(win().location.pathname).toBe("/my/items/1");
    // The page left on the way out (items/1) gets its snapshot back.
    expect(takeRestore("/my/items/1")).toMatchObject({ scrollY: expect.any(Number) });
  });

  it("a page registered with useReturnPoint gives its label and UI state at leave time", async () => {
    let filter = "first";
    function Listed() {
      useReturnPoint("/my/items/1", "Items", () => ({ filter }));
      return <p>list</p>;
    }
    render(<AppShell themePath="my/items/[id]" Component={Listed} props={{}} location="/my/items/1" />);
    await act(() => {}, 10);
    filter = "typed later";
    await clickLink("/my/items/2");
    expect(originOf("/my/items/2")).toMatchObject({ from: "/my/items/1", label: "Items" });
    await act(() => {
      win().happyDOM.setURL(ORIGIN + "/my/items/1");
      win().dispatchEvent(new (win().PopStateEvent)("popstate"));
    }, 30);
    expect(takeRestore("/my/items/1")?.ui).toEqual({ filter: "typed later" });
  });

  it("a return lands at the scroll the page was left at; a forward move starts at the top", async () => {
    const scrolls: Array<[number, number]> = [];
    const originalScrollTo = win().scrollTo;
    win().scrollTo = (x: number, y: number) => { scrolls.push([x, y]); };
    const savedY = Object.getOwnPropertyDescriptor(win(), "scrollY");
    Object.defineProperty(win(), "scrollY", { configurable: true, value: 640 });
    try {
      await mountShell();
      await clickLink("/my/items/2");
      expect(scrolls.at(-1)).toEqual([0, 0]);
      await act(() => {
        win().happyDOM.setURL(ORIGIN + "/my/items/1");
        win().dispatchEvent(new (win().PopStateEvent)("popstate"));
      }, 30);
      expect(win().location.pathname).toBe("/my/items/1");
      expect(scrolls.at(-1)).toEqual([0, 640]);
    } finally {
      win().scrollTo = originalScrollTo;
      if (savedY) Object.defineProperty(win(), "scrollY", savedY);
      else delete win().scrollY;
    }
  });
});

describe("AppShell sidebar (Phase 21 T4)", () => {
  const { renderToString } = require("react-dom/server") as typeof import("react-dom/server");
  const clearCookie = () => {
    document.cookie = "ucc-sidebar=; Path=/; Max-Age=0";
  };
  const tearDown3 = clearCookie;
  afterEach(tearDown3);

  const shellAt = (location: string, extra: Record<string, unknown> = {}) => (
    <AppShell themePath="my/items/[id]" Component={Item} props={{ id: "1" }} location={location} {...extra} />
  );

  it("the server and the browser read the same sidebar cookie", () => inTurn({
    "SSR: checked with the collapsed cookie's prop, unchecked without; exactly one #sidebar-toggle": () => {
      const collapsed = renderToString(shellAt("/my/items/1", { sidebarCollapsed: true }));
      const open = renderToString(shellAt("/my/items/1", { sidebarCollapsed: false }));
      const toggle = (html: string) => html.match(/<input[^>]*id="sidebar-toggle"[^>]*>/g) ?? [];
      expect(toggle(collapsed)).toHaveLength(1);
      expect(toggle(open)).toHaveLength(1);
      expect(toggle(collapsed)[0]).toContain('checked=""');
      expect(toggle(open)[0]).not.toContain("checked");
      // The default column, after the page, holding the Main nav.
      expect(collapsed.indexOf('data-sidebar="default"')).toBeGreaterThan(collapsed.indexOf("data-item"));
      expect(collapsed).toContain('<nav aria-label="Main"');
    },
    "the browser (no prop) reads the same cookie, so hydration renders the same checkbox": () => {
      document.cookie = "ucc-sidebar=collapsed; Path=/";
      const server = renderToString(shellAt("/my/items/1", { sidebarCollapsed: true }));
      const browser = renderToString(shellAt("/my/items/1"));
      expect(browser).toBe(server);
      clearCookie();
      expect(renderToString(shellAt("/my/items/1"))).toBe(renderToString(shellAt("/my/items/1", { sidebarCollapsed: false })));
    },
  }, async () => { await tearDown3(); await tearDown(); await setUp(); }));

  it("flipping the checkbox writes the cookie; it survives an in-place page swap", async () => {
    pages["/my/items/2"] = { themePath: "my/items/[id]", entry: null, props: { id: "2" }, title: "Item 2", currentLocation: "/my/items/2" };
    const { container } = await mountShell();
    const box = () => container.querySelector("#sidebar-toggle") as HTMLInputElement;
    expect(box().checked).toBe(false);
    await act(() => box().click(), 10);
    expect(box().checked).toBe(true);
    expect(document.cookie).toContain("ucc-sidebar=collapsed");
    await clickLink("/my/items/2");
    expect(container.querySelector("[data-item]")?.getAttribute("data-item")).toBe("2");
    expect(box().checked).toBe(true);
    await act(() => box().click(), 10);
    expect(document.cookie).not.toContain("ucc-sidebar=collapsed");
  });

  it("the nav marks the section from the bare pathname, even with a query", () => {
    const html = renderToString(shellAt("/my/schedule?x=1"));
    expect(html).toMatch(/<a href="\/my\/schedule" aria-current="page"/);
  });
});
