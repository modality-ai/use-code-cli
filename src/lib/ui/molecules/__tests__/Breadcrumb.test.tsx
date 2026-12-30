import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { renderToString } from "react-dom/server";
import Breadcrumb, { type BreadcrumbItem } from "../Breadcrumb";
import { recordNavigation, resetReturnPointForTests, takeRestore } from "../../../web/return-point";
import { inTurn } from "../../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

describe("Breadcrumb", () => {
  it("links, separators and the current item, as h1 or span", () => inTurn({
    "renders a labelled nav with link items, separators, and a default h1 current item": () => {
      const { container } = render(
        <Breadcrumb className="mb-4 flex items-center gap-2" items={[
          { label: "Home", href: "/" },
          { label: "Sessions" },
        ]} />,
      );
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
      expect(nav).not.toBeNull();
      expect(nav.className).toBe("mb-4 flex items-center gap-2");

      const home = nav.querySelector('a[href="/"]') as HTMLAnchorElement;
      expect(home).not.toBeNull();
      expect(home.textContent).toBe("Home");
      expect(home.className).toContain("text-xs text-accent-collaboration hover:underline");
      expect(home.className).toContain("focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus");

      const h1 = nav.querySelector("h1") as HTMLElement;
      expect(h1).not.toBeNull();
      expect(h1.textContent).toBe("Sessions");
      expect(h1.className).toBe(
        "text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary",
      );

      const separators = [...nav.querySelectorAll('[aria-hidden="true"]')];
      expect(separators.length).toBe(1);
      expect(separators[0]!.textContent).toBe("/");
    },
    "renders the current item as a span when currentAs is span": () => {
      const { container } = render(
        <Breadcrumb currentAs="span" items={[
          { label: "Home", href: "/" },
          { label: "Schedule", href: "/my/schedule" },
          { label: "Evening walk" },
        ]} />,
      );
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
      expect(nav.querySelector("h1")).toBeNull();

      const current = nav.querySelector("span.truncate") as HTMLElement;
      expect(current).not.toBeNull();
      expect(current.textContent).toBe("Evening walk");
      expect(current.className).toBe("truncate text-xs font-medium text-text-muted");

      const schedule = [...nav.querySelectorAll("a")].find(
        (node) => node.textContent === "Schedule",
      ) as HTMLAnchorElement | undefined;
      expect(schedule?.getAttribute("href")).toBe("/my/schedule");
      expect(nav.querySelectorAll('[aria-hidden="true"]').length).toBe(2);
    },
  }, async () => { await tearDown(); await tearDown2(); }));

  it("titles, trailing children and the caller's classes", () => inTurn({
    "honours title attributes and ignores href on the current item": () => {
      const { container } = render(
        <Breadcrumb items={[
          { label: "Home", href: "/", title: "Home page" },
          { label: "Trash", href: "/my/trash", title: "Trash" },
        ]} />,
      );
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
      const home = nav.querySelector('a[href="/"]') as HTMLAnchorElement;
      expect(home.getAttribute("title")).toBe("Home page");
      expect(nav.querySelector('a[href="/my/trash"]')).toBeNull();

      const h1 = nav.querySelector("h1") as HTMLElement;
      expect(h1.textContent).toBe("Trash");
      expect(h1.getAttribute("title")).toBe("Trash");
    },
    "renders trailing children after the current item": () => {
      const { container } = render(
        <Breadcrumb items={[{ label: "Home", href: "/" }, { label: "Schedule" }]}>
          <span className="ml-auto">3 scheduled</span>
        </Breadcrumb>,
      );
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
      expect(nav.textContent).toContain("3 scheduled");

      const ol = nav.querySelector("ol") as HTMLElement;
      const trailing = nav.querySelector("span.ml-auto") as HTMLElement;
      expect(trailing).not.toBeNull();
      // The trail is an ol now: the slot follows the list, not the h1 itself.
      expect(ol.nextElementSibling).toBe(trailing);
      expect(ol.lastElementChild!.querySelector("h1")).not.toBeNull();
    },
    "lets the caller replace the current item classes": () => {
      const { container } = render(
        <Breadcrumb currentClassName="text-2xl font-semibold font-display" items={[
          { label: "Home", href: "/" },
          { label: "Sessions" },
        ]} />,
      );
      const h1 = container.querySelector("h1") as HTMLElement;
      expect(h1.className).toBe("text-2xl font-semibold font-display");
    },
  }, async () => { await tearDown(); await tearDown2(); }));
});

describe("Breadcrumb list markup (Phase 20)", () => {
  it("nav > ol > li, and a static trail without returnFor", () => inTurn({
    "is nav > ol > li with aria-current on the last item and aria-hidden separators": () => {
      const { container } = render(
        <Breadcrumb items={[{ label: "Home", href: "/" }, { label: "Schedule", href: "/my/schedule" }, { label: "Walk" }]} />,
      );
      const lis = [...container.querySelectorAll('nav[aria-label="Breadcrumb"] > ol > li')];
      expect(lis.map((li) => li.textContent)).toEqual(["Home", "/Schedule", "/Walk"]);
      const current = container.querySelectorAll('[aria-current="page"]');
      expect(current.length).toBe(1);
      expect(current[0]!.tagName).toBe("H1");
      expect(current[0]!.textContent).toBe("Walk");
      for (const sep of container.querySelectorAll('li > [aria-hidden="true"]')) expect(sep.textContent).toBe("/");
      expect(container.querySelectorAll("h1").length).toBe(1);
    },
    "keeps the static trail when returnFor is omitted, even with a stored origin": async () => {
      installFakeStorage();
      recordNavigation("/my/sessions", "/my/notifications");
      const { container } = render(<Breadcrumb items={[{ label: "Home", href: "/" }, { label: "Notifications" }]} />);
      await act(() => {}, 10);
      expect(container.querySelector("[data-crumb-chip]")).toBeNull();
      expect(container.querySelector("[data-crumb-marker]")).toBeNull();
      expect(container.querySelector("nav")!.className).toBe("");
    },
  }, async () => { await tearDown(); await tearDown2(); }));
});

// A fake sessionStorage for each case, never the real one; restored by descriptor.
const g = globalThis as any;
let savedStorage: PropertyDescriptor | undefined;
let installed = false;
function installFakeStorage() {
  if (!installed) savedStorage = Object.getOwnPropertyDescriptor(g, "sessionStorage");
  installed = true;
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
}
const tearDown2 = () => {
  if (!installed) return;
  if (savedStorage) Object.defineProperty(g, "sessionStorage", savedStorage);
  else delete g.sessionStorage;
  installed = false;
  resetReturnPointForTests();
};
afterEach(tearDown2);

const LONG = "use-code-cli-design-review-1225-1545-2";
const TERMINAL: BreadcrumbItem[] = [
  { label: "Home", href: "/" },
  { label: "Sessions", href: "/my/sessions" },
  { label: "po-use-code-cli", href: "/my/session/abc", truncate: true },
  { label: "Terminal" },
];
const mount = async (items: BreadcrumbItem[], returnFor = "/my/terminal/pty-1-9", currentAs: "h1" | "span" = "span") => {
  const utils = render(<Breadcrumb items={items} currentAs={currentAs} returnFor={returnFor} />);
  await act(() => {}, 10);
  return utils;
};
/** The li a phone shows: not hidden below sm. */
/** Clicks like the browser would, with the real navigation stopped at the document (after React). */
const plainClick = (el: Element, init: MouseEventInit = {}) => {
  const stop = (e: Event) => e.preventDefault();
  document.addEventListener("click", stop);
  el.dispatchEvent(new (g.window.MouseEvent)("click", { bubbles: true, cancelable: true, button: 0, ...init }));
  document.removeEventListener("click", stop);
};
const phoneItems = (c: HTMLElement) =>
  [...c.querySelectorAll("ol > li")].filter((li) => !/(^| )hidden( |$)/.test(li.className));

describe("Breadcrumb way back (returnFor)", () => {
  const setUp = () => installFakeStorage();
  beforeEach(setUp);

  it("the origin: a marked crumb, or a Back chip with its label", () => inTurn({
    "marks the origin crumb with ↩ and the sr-only note; no chip": async () => {
      recordNavigation("/my/session/abc?x=1", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const origin = container.querySelector("[data-crumb-origin]") as HTMLAnchorElement;
      expect(origin).not.toBeNull();
      // It goes back to the exact page left (search kept), so its snapshot matches.
      expect(origin.getAttribute("href")).toBe("/my/session/abc?x=1");
      expect(origin.querySelector("[data-crumb-marker]")?.getAttribute("aria-hidden")).toBe("true");
      expect(origin.querySelector(".sr-only")?.textContent).toBe(" (where you came from)");
      expect(origin.className).toContain("font-semibold");
      expect(container.querySelector("[data-crumb-chip]")).toBeNull();
      expect(container.querySelectorAll("[data-crumb-marker]").length).toBe(1);
    },
    "an origin outside the trail gets a plain 'Back to' link chip (no shortcut hint)": async () => {
      recordNavigation("/my/notifications", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const chip = container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
      expect(chip.tagName).toBe("A");
      expect(chip.getAttribute("href")).toBe("/my/notifications");
      expect(chip.textContent!.startsWith("←Back to ")).toBe(true);
      expect(chip.querySelector('[aria-hidden="true"]')?.textContent).toBe("←");
      expect(chip.hasAttribute("aria-keyshortcuts")).toBe(false);
      expect(chip.querySelector("kbd")).toBeNull();
      expect(container.querySelector("[data-crumb-marker]")).toBeNull();
    },
    "uses the label the origin page registered, e.g. 'Back to Notifications'": async () => {
      // The label comes from return-point (useReturnPoint); seed the record as it stores it.
      g.sessionStorage.setItem(
        "ucc:return:v1",
        JSON.stringify({ records: { "/my/terminal/pty-1-9": { from: "/my/notifications", label: "Notifications", at: Date.now() } }, snapshots: {} }),
      );
      const { container } = await mount(TERMINAL);
      const chip = container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
      expect(chip.textContent).toBe("←Back to Notifications");
      expect(chip.getAttribute("title")).toBe("Back to Notifications");
    },
  }, async () => { await tearDown(); await tearDown2(); await setUp(); }));

  it("no marker without an origin, nor in the server's render", () => inTurn({
    "no origin (direct visit) → neither marker nor chip": async () => {
      const { container } = await mount(TERMINAL);
      expect(container.querySelector("[data-crumb-marker]")).toBeNull();
      expect(container.querySelector("[data-crumb-chip]")).toBeNull();
      expect(container.querySelector("[data-crumb-back]")).toBeNull();
    },
    "the server render has no marker or chip; they appear after mount": () => {
      recordNavigation("/my/notifications", "/my/terminal/pty-1-9");
      const html = renderToString(<Breadcrumb items={TERMINAL} currentAs="span" returnFor="/my/terminal/pty-1-9" />);
      expect(html).not.toContain("data-crumb-chip");
      expect(html).not.toContain("data-crumb-marker");
      expect(html).toContain('aria-current="page"');
    },
  }, async () => { await tearDown(); await tearDown2(); await setUp(); }));

  it("a plain click on the way back marks a return, a modified one does not", () => inTurn({
    "clicking the ↩ crumb or the chip marks a return for its target before the shell navigates": async () => {
      recordNavigation("/my/sessions", "/my/session/abc");
      recordNavigation("/my/session/abc", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const origin = container.querySelector("[data-crumb-origin]") as HTMLAnchorElement;
      plainClick(origin);
      expect(takeRestore("/my/session/abc")).not.toBeNull();
    },
    "a modified click marks nothing": async () => {
      recordNavigation("/my/sessions", "/my/session/abc");
      recordNavigation("/my/session/abc", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const origin = container.querySelector("[data-crumb-origin]") as HTMLAnchorElement;
      plainClick(origin, { metaKey: true });
      expect(takeRestore("/my/session/abc")).toBeNull();
    },
    "the chip click marks its target too": async () => {
      recordNavigation("/my/notifications", "/my/sessions");
      recordNavigation("/my/sessions", "/my/terminal/pty-1-9");
      const { container } = await mount([{ label: "Home", href: "/" }, { label: "Terminal" }]);
      const chip = container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
      plainClick(chip);
      expect(takeRestore("/my/sessions")).not.toBeNull();
    },
  }, async () => { await tearDown(); await tearDown2(); await setUp(); }));

  it("truncates entity names 22 / 15 and keeps the full name in title and the accessible text", async () => {
    const items = TERMINAL.map((it) => (it.truncate ? { ...it, label: LONG } : it));
    const { container } = await mount(items);
    const link = container.querySelector('a[href="/my/session/abc"]') as HTMLAnchorElement;
    const [desktop, mobile] = [...link.querySelectorAll('span[aria-hidden="true"]')].filter((s) => s.textContent !== "‹");
    expect(desktop!.textContent).toBe("use-code-c…25-1545-2");
    expect(desktop!.textContent!.length).toBe(22 - 2);
    expect(mobile!.textContent).toBe("use-co…1545-2");
    expect(link.querySelector(".sr-only")!.textContent).toBe(LONG);
    expect(link.getAttribute("title")).toBe(LONG);
    // Section names and the current page never shorten.
    expect(container.querySelector('a[href="/my/sessions"]')!.textContent).toBe("Sessions");
  });

  it("the phone row's back slot: the origin, else the parent, never Home", () => inTurn({
    "phone row: ‹ origin / current when there is an origin": async () => {
      recordNavigation("/my/session/abc", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const shown = phoneItems(container as HTMLElement);
      expect(shown).toHaveLength(2);
      expect(shown[0]!.querySelector("a")!.getAttribute("href")).toBe("/my/session/abc");
      expect(shown[0]!.textContent).toContain("‹");
      expect(shown[1]!.querySelector('[aria-current="page"]')!.textContent).toBe("Terminal");
    },
    "phone row: an outside origin takes the back slot": async () => {
      recordNavigation("/my/notifications", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const shown = phoneItems(container as HTMLElement);
      expect(shown).toHaveLength(2);
      expect(shown[0]!.hasAttribute("data-crumb-back")).toBe(true);
      expect(shown[0]!.querySelector("a")!.getAttribute("href")).toBe("/my/notifications");
      expect(shown[0]!.className).toContain("sm:hidden");
    },
    "phone row: no origin → the parent; Home is never the back slot": async () => {
      const { container } = await mount(TERMINAL);
      const shown = phoneItems(container as HTMLElement);
      expect(shown.map((li) => li.querySelector("a,span[aria-current]")!.textContent)).toEqual(["‹po-use-code-cli", "Terminal"]);
      const list = await mount([{ label: "Home", href: "/" }, { label: "Sessions" }], "/my/sessions", "h1");
      const listShown = phoneItems(list.container as HTMLElement);
      expect(listShown).toHaveLength(1);
      expect(listShown[0]!.querySelector("h1")!.textContent).toBe("Sessions");
      // Its separator is hidden on a phone (nothing before it).
      expect(listShown[0]!.querySelector('[aria-hidden="true"]')!.className).toContain("hidden sm:inline");
    },
  }, async () => { await tearDown(); await tearDown2(); await setUp(); }));

  it("renders one h1 in way-back mode too", async () => {
    recordNavigation("/my/notifications", "/my/sessions");
    const { container } = await mount([{ label: "Home", href: "/" }, { label: "Sessions" }], "/my/sessions", "h1");
    expect(container.querySelectorAll("h1").length).toBe(1);
  });
});

describe("compact: a narrow column title (Phase 21 T5b)", () => {
  const setUp2 = () => installFakeStorage();
  beforeEach(setUp2);

  it("compact shortens the Back chip; without it nothing changes", () => inTurn({
    "the Back chip is icon-only with the full label as aria-label and title; the trail never wraps": async () => {
      recordNavigation("/my/addon", "/my/see-desktop");
      const items: BreadcrumbItem[] = [{ label: "Home", href: "/" }, { label: "Desktop" }];
      const { container } = render(<Breadcrumb items={items} currentAs="span" returnFor="/my/see-desktop" compact />);
      await act(() => {}, 10);
      const chip = container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
      expect(chip).not.toBeNull();
      expect(chip.hasAttribute("data-crumb-chip-compact")).toBe(true);
      expect(chip.textContent).toBe("←");
      expect(chip.getAttribute("aria-label")).toMatch(/^Back to /);
      expect(chip.getAttribute("title")).toBe(chip.getAttribute("aria-label"));
      const ol = container.querySelector("ol")!;
      expect(ol.className).toContain("flex-nowrap");
      expect(ol.className).toContain("overflow-hidden");
      expect(ol.className).not.toContain("flex-wrap ");
      expect(ol.className).not.toContain("sm:flex-wrap");
    },
    "without compact the page-header chip is unchanged (labelled, no aria-label)": async () => {
      recordNavigation("/my/notifications", "/my/terminal/pty-1-9");
      const { container } = await mount(TERMINAL);
      const chip = container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
      expect(chip.textContent!.startsWith("←Back to ")).toBe(true);
      expect(chip.hasAttribute("aria-label")).toBe(false);
      expect(chip.hasAttribute("data-crumb-chip-compact")).toBe(false);
    },
  }, async () => { await tearDown(); await tearDown2(); await setUp2(); }));
});
