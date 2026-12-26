import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { act, render } from "reshow-unit";
import { SideBarColumn } from "../SideBarColumn";
import { SIDEBAR, SIDEBAR_WIDTH_KEY } from "../../../../lib/web/sidebar-resize";
import { SIDEBAR_TOGGLE_ID } from "../../../../lib/web/sidebar-state";

/**
 * Phase 21 T3. Storage is a fake installed on window for each case (never the
 * real one). The test DOM has no layout: documentElement.clientWidth is 0, so
 * the budget is "own range only" unless a case stubs it.
 */
let data: Map<string, string>;
let savedLocal: PropertyDescriptor | undefined;

beforeEach(() => {
  data = new Map();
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
  savedLocal = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", { value: fake, configurable: true });
});

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty(SIDEBAR.var);
  delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
  document.body.style.paddingRight = "";
  if (savedLocal) Object.defineProperty(window, "localStorage", savedLocal);
  else delete (window as unknown as Record<string, unknown>).localStorage;
});

const rootW = () => document.documentElement.style.getPropertyValue(SIDEBAR.var);
const handleOf = (c: Element) => c.querySelector("[data-sidebar-resize]") as HTMLElement;
const press = async (el: HTMLElement, key: string, times = 1) => {
  const KE = (el.ownerDocument.defaultView as any).KeyboardEvent;
  for (let i = 0; i < times; i++) await act(() => void el.dispatchEvent(new KE("keydown", { key, bubbles: true, cancelable: true })));
};

describe("SideBarColumn markup (§2)", () => {
  it("renders the header, body, rail and handle hooks; data-sidebar follows variant", () => {
    const page = render(<div><SideBarColumn>body</SideBarColumn></div>);
    const aside = page.container.querySelector("aside")!;
    expect(aside.getAttribute("data-sidebar")).toBe("page");
    for (const hook of ["data-sidebar-header", "data-sidebar-body", "data-sidebar-rail", "data-sidebar-resize"]) {
      expect(aside.querySelector(`[${hook}]`)).not.toBeNull();
    }
    expect(aside.querySelector("[data-sidebar-body]")?.textContent).toBe("body");
    expect(aside.getAttribute("class")).toContain("overflow-hidden");
    expect(aside.querySelector("[data-sidebar-body]")?.getAttribute("class")).toContain("min-h-0 flex-1 overflow-y-auto");
    // No checkbox inside: AppShell owns the single #sidebar-toggle.
    expect(aside.querySelector("input")).toBeNull();
    cleanup();
    const def = render(<div><SideBarColumn variant="default" /></div>);
    expect(def.container.querySelector("aside")?.getAttribute("data-sidebar")).toBe("default");
  });

  it("no title: the header holds only the collapse toggle; the aside is named 'Sidebar'", () => {
    const r = render(<div><SideBarColumn variant="default" /></div>);
    const aside = r.container.querySelector("aside")!;
    const header = aside.querySelector("[data-sidebar-header]")!;
    expect(header.children).toHaveLength(1);
    expect(header.querySelector('[data-sidebar-toggle="collapse"]')).not.toBeNull();
    expect(aside.querySelector("[data-sidebar-title]")).toBeNull();
    expect(header.getAttribute("class")).toContain("justify-end");
    expect(aside.getAttribute("aria-label")).toBe("Sidebar");
  });

  it("title='Left': shows the title and names the aside 'Left'; label overrides", () => {
    const r = render(<div><SideBarColumn title="Left" /></div>);
    const aside = r.container.querySelector("aside")!;
    expect(aside.querySelector("[data-sidebar-title]")?.textContent).toBe("Left");
    expect(aside.querySelector("[data-sidebar-header]")?.getAttribute("class")).toContain("justify-between");
    expect(aside.getAttribute("aria-label")).toBe("Left");
    cleanup();
    const l = render(<div><SideBarColumn title={<b>Left</b>} /></div>);
    expect(l.container.querySelector("aside")?.getAttribute("aria-label")).toBe("Sidebar");
    cleanup();
    const n = render(<div><SideBarColumn title="Left" label="Page tools" /></div>);
    expect(n.container.querySelector("aside")?.getAttribute("aria-label")).toBe("Page tools");
  });

  it("toggles: 'Collapse sidebar' / 'Expand sidebar', labels for #sidebar-toggle, each handing focus to the other", () => {
    const r = render(<div><SideBarColumn /></div>);
    const c = r.container.querySelector('[data-sidebar-toggle="collapse"]')!;
    const o = r.container.querySelector('[data-sidebar-toggle="reopen"]')!;
    expect([c.getAttribute("aria-label"), c.getAttribute("title")]).toEqual(["Collapse sidebar", "Collapse sidebar"]);
    expect([o.getAttribute("aria-label"), o.getAttribute("title")]).toEqual(["Expand sidebar", "Expand sidebar"]);
    expect(c.getAttribute("for")).toBe(SIDEBAR_TOGGLE_ID);
    expect(o.getAttribute("for")).toBe(SIDEBAR_TOGGLE_ID);
    expect(o.closest("[data-sidebar-rail]")).not.toBeNull();
  });

  it("the separator: role, name, range and the default value", () => {
    const r = render(<div><SideBarColumn /></div>);
    const h = handleOf(r.container);
    expect(h.getAttribute("role")).toBe("separator");
    expect(h.getAttribute("aria-orientation")).toBe("vertical");
    expect(h.getAttribute("aria-label")).toBe("Resize sidebar");
    expect([h.getAttribute("aria-valuemin"), h.getAttribute("aria-valuemax"), h.getAttribute("aria-valuenow")]).toEqual(["80", "360", "112"]);
    expect(h.getAttribute("tabindex")).toBe("0");
    expect(h.getAttribute("title")).toBe("Drag to resize");
  });
});

describe("sidebar-resize (§6)", () => {
  it("keys: ±8, Home → 112, each saved under ucc:sidebar-w:v1", async () => {
    const r = render(<div><SideBarColumn /></div>);
    const h = handleOf(r.container);
    await press(h, "ArrowRight");
    expect([rootW(), h.getAttribute("aria-valuenow"), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["120px", "120", "120"]);
    await press(h, "ArrowLeft", 2);
    expect([rootW(), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["104px", "104"]);
    await press(h, "Home");
    expect([rootW(), h.getAttribute("aria-valuenow"), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["112px", "112", "112"]);
    await press(h, "a");
    expect(rootW()).toBe("112px");
  });

  it("clamps to 80–360", async () => {
    const r = render(<div><SideBarColumn /></div>);
    const h = handleOf(r.container);
    await press(h, "ArrowLeft", 10);
    expect([rootW(), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["80px", "80"]);
    await press(h, "ArrowRight", 40);
    expect([rootW(), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["360px", "360"]);
  });

  it("at lg with no main column, the budget is the viewport less body padding-right less 320", async () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1100, configurable: true });
    document.body.style.paddingRight = "580px"; // 1100 − 580 − 320 = 200
    const r = render(<div><SideBarColumn /></div>);
    const h = handleOf(r.container);
    await press(h, "ArrowRight", 20);
    expect(rootW()).toBe("200px");
  });

  it("applies the saved width after mount (clamped)", async () => {
    data.set(SIDEBAR_WIDTH_KEY, "500");
    const r = render(<div><SideBarColumn /></div>);
    await act(() => {}, 0);
    expect(rootW()).toBe("360px");
    expect(handleOf(r.container).getAttribute("aria-valuenow")).toBe("360");
  });

  it("no saved width: the default stands and nothing is written", async () => {
    render(<div><SideBarColumn /></div>);
    await act(() => {}, 0);
    expect(rootW()).toBe("");
    expect(data.has(SIDEBAR_WIDTH_KEY)).toBe(false);
  });

  it("an unreadable saved width: the default stands", async () => {
    data.set(SIDEBAR_WIDTH_KEY, "{not a number");
    render(<div><SideBarColumn /></div>);
    await act(() => {}, 0);
    expect(rootW()).toBe("");
  });

  it("two columns mounted: only the one whose handle is used updates its aria-valuenow", async () => {
    const r = render(
      <div>
        <SideBarColumn variant="default" />
        <SideBarColumn title="Left" />
      </div>,
    );
    const [hidden, visible] = [...r.container.querySelectorAll("[data-sidebar-resize]")] as HTMLElement[];
    await press(visible as HTMLElement, "ArrowRight", 2);
    expect((visible as HTMLElement).getAttribute("aria-valuenow")).toBe("128");
    expect((hidden as HTMLElement).getAttribute("aria-valuenow")).toBe("112");
    expect([rootW(), data.get(SIDEBAR_WIDTH_KEY)]).toEqual(["128px", "128"]);
  });
});

describe("phone fixes from the T4 live check (Phase 21 T5), replaced by T36", () => {
  // T36 (Q4 = b): there is no phone toggle or collapsed strip any more; the
  // old 8a (phone focus ring) and 8b (44px strip) assertions are gone with them.
  it("8a → T36: neither toggle carries phone tap-target classes (both are display:none below lg)", () => {
    const r = render(<div><SideBarColumn title="Left" /></div>);
    for (const t of r.container.querySelectorAll("[data-sidebar-toggle]")) {
      expect(t.getAttribute("class")).not.toContain("max-lg:ring-inset");
      expect(t.getAttribute("class")).not.toContain("max-lg:h-11");
    }
  });

  it("8b → T36: index.css has no collapsed phone strip rule", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const css = readFileSync(new URL("../../../../styles/index.css", import.meta.url), "utf8");
    const phone = css.slice(css.indexOf("@media (max-width: 63.98rem)"));
    expect(phone).not.toMatch(/body:has\(#sidebar-toggle:checked\) \[data-sidebar="page"\] \{/);
  });
});

describe("phone fixes from the T5 live check (Phase 21 T5b)", () => {
  it("1: no bottom margin on the column itself; the default's phone gap is in index.css", () => {
    const r = render(<div><SideBarColumn title="Left" /></div>);
    const cls = r.container.querySelector("aside")!.getAttribute("class")!;
    expect(cls).not.toMatch(/(^| )mb-3( |$)/);
    expect(cls).not.toContain("lg:mb-0");
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const css = readFileSync(new URL("../../../../styles/index.css", import.meta.url), "utf8");
    const phone = css.slice(css.indexOf("@media (max-width: 63.98rem)"));
    const rule = /#root > \[data-sidebar="default"\] \{([^}]*)\}/.exec(phone)?.[1] ?? "";
    expect(rule).toContain("order: -1");
    expect(rule).toContain("margin-bottom: 0.75rem");
  });

  it("2 → T36: no title copy in the rail (it was the collapsed phone strip's); the header title is inset 12px on phones", () => {
    const r = render(<div><SideBarColumn title="Left" /></div>);
    expect(r.container.querySelector("[data-sidebar-rail] > div")).toBeNull();
    const title = r.container.querySelector("[data-sidebar-title]")!;
    expect(title.textContent).toBe("Left");
    // px-2 (8) on the column + pl-1 (4).
    expect(title.getAttribute("class")!.split(/\s+/)).toContain("max-lg:pl-1");
  });

  it("3: no children → no body, no header margin, no phone padding; with children all three stay", () => {
    const bare = render(<div><SideBarColumn title="Left" /></div>);
    const a = bare.container.querySelector("aside")!;
    expect(a.querySelector("[data-sidebar-body]")).toBeNull();
    expect(a.querySelector("[data-sidebar-header]")!.getAttribute("class")).not.toContain("mb-2");
    expect(a.getAttribute("class")).toContain("max-lg:py-0");
    cleanup();
    const full = render(<div><SideBarColumn title="Left"><p>tools</p></SideBarColumn></div>);
    const b = full.container.querySelector("aside")!;
    expect(b.querySelector("[data-sidebar-body]")?.textContent).toBe("tools");
    expect(b.querySelector("[data-sidebar-header]")!.getAttribute("class")).toContain("mb-2");
    expect(b.getAttribute("class")).not.toContain("max-lg:py-0");
  });
});

describe("phone insets (Phase 21 T6 nit, reworked by T36)", () => {
  // T36: no toggle sits flush right on phones any more, so the column no
  // longer gives up its right padding (max-lg:pr-0) and the body no longer
  // takes it back (max-lg:pr-2); an untitled row has 2px sides like D1's.
  it("titled columns keep 8px sides on phones; untitled rows (page or default) have 2px; desktop insets unchanged", () => {
    for (const el of [<SideBarColumn title="Left" />, <SideBarColumn title="Left"><p>x</p></SideBarColumn>, <SideBarColumn variant="default"><p>x</p></SideBarColumn>, <SideBarColumn><p>x</p></SideBarColumn>]) {
      const r = render(<div>{el}</div>);
      const aside = r.container.querySelector("aside")!;
      const cls = aside.getAttribute("class")!.split(/\s+/);
      const titled = aside.querySelector("[data-sidebar-title]") !== null;
      expect(cls.includes("max-lg:px-0.5")).toBe(!titled);
      expect(cls).not.toContain("max-lg:pr-0");
      expect(cls).toContain("px-2"); // desktop keeps its 8px sides
      const header = aside.querySelector("[data-sidebar-header]")!.getAttribute("class")!.split(/\s+/);
      expect(header).toContain("max-lg:mr-0");
      expect(header).toContain("mr-1"); // desktop keeps the 6px gap to the handle
      expect(aside.querySelector("[data-sidebar-rail]")!.getAttribute("class")!.split(/\s+/)).toContain("max-lg:hidden");
      cleanup();
    }
  });

  it("a titled column's body has no phone-only right inset (the column keeps its own)", () => {
    const r = render(<div><SideBarColumn title="Left"><p>x</p></SideBarColumn></div>);
    expect(r.container.querySelector("[data-sidebar-body]")!.getAttribute("class")).not.toContain("max-lg:pr-2");
  });
});

// ---- T36 (D1 Q4 = b): below lg every left column is always open, with no toggle ----
describe("T36: no collapse switch on a phone", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const css = readFileSync(new URL("../../../../styles/index.css", import.meta.url), "utf8");
  /** The body of the `@media (max-width: 63.98rem)` block holding `needle`. */
  const phoneBlock = (needle: string): string => {
    let from = 0;
    for (;;) {
      const at = css.indexOf("@media (max-width: 63.98rem) {", from);
      if (at < 0) throw new Error("no phone block with " + needle);
      let depth = 0;
      let i = css.indexOf("{", at);
      const open = i;
      for (; i < css.length; i++) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}" && --depth === 0) break;
      }
      const body = css.slice(open + 1, i);
      if (body.includes(needle)) return body;
      from = i;
    }
  };
  const ruleText = (block: string, selector: string) => {
    const at = block.indexOf(selector + " {");
    expect(at).toBeGreaterThanOrEqual(0);
    return block.slice(at, block.indexOf("}", at) + 1);
  };

  /**
   * A phone, as far as the test DOM can be one: Tailwind's max-lg:hidden and
   * index.css's own #sidebar-toggle phone rule apply, and nothing from the lg
   * block does (that is where the collapse rules now live). The real
   * AppShell renders with the ucc-sidebar=collapsed cookie, page and default
   * columns alike.
   */
  let style: HTMLStyleElement | null = null;
  const asPhone = () => {
    style = document.createElement("style");
    style.textContent = `.max-lg\\:hidden { display: none; }\n${ruleText(phoneBlock("#sidebar-toggle {"), "#sidebar-toggle")}`;
    document.head.appendChild(style);
  };
  afterEach(() => {
    style?.remove();
    style = null;
  });
  const shown = (el: Element | null) => !!el && (el as HTMLElement).checkVisibility();

  const shell = async (Page: React.ComponentType) => {
    const AppShell = (await import("../../../../lib/web/app-shell")).default;
    return render(<AppShell themePath="my/addon" Component={Page} props={{}} location="/my/addon" sidebarCollapsed />)
      .container as HTMLElement;
  };
  const cases: Array<[string, React.ComponentType]> = [
    ["the default row", () => <p>page</p>],
    ["a titled page column", () => <SideBarColumn title="Left"><p>tools</p></SideBarColumn>],
    ["an untitled page column", () => <SideBarColumn><p>tools</p></SideBarColumn>],
    ["a titled, body-less page column", () => <SideBarColumn title="Left" />],
  ];

  for (const [name, Page] of cases) {
    it(`1: ${name}: no Collapse/Expand control and no #sidebar-toggle is rendered (display:none) on a phone`, async () => {
      asPhone();
      const el = await shell(Page);
      const column = el.querySelector(name === "the default row" ? 'aside[data-sidebar="default"]' : 'aside[data-sidebar="page"]')!;
      const toggles = [...column.querySelectorAll("[data-sidebar-toggle]")];
      expect(toggles.map((t) => t.getAttribute("aria-label"))).toEqual(["Collapse sidebar", "Expand sidebar"]);
      for (const t of toggles) expect(shown(t)).toBe(false);
      const box = el.ownerDocument.getElementById(SIDEBAR_TOGGLE_ID) as HTMLInputElement;
      expect(box.checked).toBe(true); // the desktop state is there...
      expect(shown(box)).toBe(false); // ...but not reachable on a phone
    });

    it(`2: ${name}: the collapsed cookie is ignored on a phone: title and body shown, the rail hidden`, async () => {
      asPhone();
      const el = await shell(Page);
      const column = el.querySelector(name === "the default row" ? 'aside[data-sidebar="default"]' : 'aside[data-sidebar="page"]')!;
      expect(shown(column)).toBe(true);
      expect(shown(column.querySelector("[data-sidebar-rail]"))).toBe(false);
      const title = column.querySelector("[data-sidebar-title]");
      if (title) expect(shown(title)).toBe(true);
      const body = column.querySelector("[data-sidebar-body]");
      if (name !== "a titled, body-less page column") expect(shown(body)).toBe(true);
    });
  }

  it("3: crossing lg either way leaves the saved state alone: still checked, no cookie written", async () => {
    asPhone();
    const el = await shell(() => <SideBarColumn title="Left"><p>tools</p></SideBarColumn>);
    const box = el.ownerDocument.getElementById(SIDEBAR_TOGGLE_ID) as HTMLInputElement;
    const cookie = document.cookie;
    const prev = Object.getOwnPropertyDescriptor(window, "innerWidth");
    try {
      for (const w of [390, 1280, 390]) {
        Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
        window.dispatchEvent(new window.Event("resize"));
      }
    } finally {
      if (prev) Object.defineProperty(window, "innerWidth", prev);
      else delete (window as unknown as Record<string, unknown>).innerWidth;
    }
    expect(box.checked).toBe(true);
    expect(document.cookie).toBe(cookie);
  });

  it("4: a title row keeps its 44px on a phone, centred, the title free to use the full width", () => {
    const r = render(<div><SideBarColumn title="A very long page column title that has to truncate"><p>x</p></SideBarColumn></div>);
    const header = r.container.querySelector("[data-sidebar-header]")!.getAttribute("class")!.split(/\s+/);
    expect(header).toEqual(expect.arrayContaining(["max-lg:min-h-11", "items-center", "justify-between"]));
    const title = r.container.querySelector("[data-sidebar-title]")!.getAttribute("class")!.split(/\s+/);
    expect(title).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    // The only other header child is the toggle, gone on phones.
    const others = [...r.container.querySelector("[data-sidebar-header]")!.children].filter((c) => !c.hasAttribute("data-sidebar-title"));
    expect(others.map((c) => c.getAttribute("data-sidebar-toggle"))).toEqual(["collapse"]);
    expect(others[0]!.getAttribute("class")!.split(/\s+/)).toContain("max-lg:hidden");
  });

  it("4: an untitled page column is one 48px row of its body; an empty one (no title, no body) is hidden and marked for --sidebar-pin-h 0", () => {
    const row = render(<div><SideBarColumn><p>x</p></SideBarColumn></div>);
    const a = row.container.querySelector("aside")!;
    expect(a.getAttribute("class")!.split(/\s+/)).toEqual(expect.arrayContaining(["max-lg:h-12", "max-lg:flex-row", "max-lg:items-center", "max-lg:py-0"]));
    expect(a.hasAttribute("data-sidebar-empty")).toBe(false);
    expect(a.getAttribute("class")!.split(/\s+/)).not.toContain("max-lg:hidden");
    cleanup();
    const bare = render(<div><SideBarColumn /></div>);
    const b = bare.container.querySelector("aside")!;
    expect(b.hasAttribute("data-sidebar-empty")).toBe(true);
    expect(b.getAttribute("class")!.split(/\s+/)).toContain("max-lg:hidden");
    cleanup();
    const titled = render(<div><SideBarColumn title="Left" /></div>);
    expect(titled.container.querySelector("aside")!.hasAttribute("data-sidebar-empty")).toBe(false);
    // The CSS side: 0px for an empty column, read after (and so over) the body-less 46px.
    const phone = phoneBlock("--sidebar-pin-h: 0px");
    expect(phone).toContain(':root:has(aside[data-sidebar="page"][data-sidebar-empty]) {\n    --sidebar-pin-h: 0px;');
  });

  it("5: from lg up the toggles and rail are untouched: lg-only display classes stay off them", () => {
    const r = render(<div><SideBarColumn title="Left"><p>x</p></SideBarColumn></div>);
    for (const t of r.container.querySelectorAll("[data-sidebar-toggle]")) {
      const cls = t.getAttribute("class")!.split(/\s+/);
      expect(cls.some((c) => c.startsWith("lg:hidden") || c === "hidden")).toBe(false);
    }
    expect(r.container.querySelector("[data-sidebar-rail]")!.getAttribute("class")!.split(/\s+/)).toEqual(
      expect.arrayContaining(["flex", "flex-col", "items-center", "max-lg:hidden"]),
    );
  });
});
