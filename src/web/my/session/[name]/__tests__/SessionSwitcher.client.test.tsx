import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SessionView, { H1_MOBILE_MAX, forgetAutoScroll } from "../SessionView.client";
import SwitcherStrip, { chipLook } from "../SwitcherStrip.client";
import { shouldFade } from "../../../../../lib/web/should-fade";
import SessionSwitcher, {
  CARD_NAME_MAX,
  CARD_NAME_MAX_SHEET,
  SessionCard,
  cardLook,
} from "../SessionSwitcher.client";
import { navigate } from "../SwitcherNav.client";

// SessionCard navigates through the app shell itself, so spy on that module's
// export (same save/restore idea as navigate.to below; spyOn reaches the live
// binding, mock.module would not, as the component is imported statically).
import * as appShell from "../../../../../lib/web/app-shell";
const appShellNavigations: Array<{ href: string; options?: { restoreToBottom?: boolean } }> = [];
let navigateToSpy: ReturnType<typeof spyOn> | undefined;
import { clickAndWait, isolateDom } from "../../../../../lib/testing/isolate-dom";
import { forgetPeers, placeholderCount, recallPeers, rememberPeers, type ProjectSession } from "../project-sessions";
import { middleTruncate } from "../../../../../lib/web/middle-truncate";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { inTurn } from "../../../../../lib/__tests__/named-cases";
import { until } from "../../../../../lib/__tests__/until";

const CWD = "/repo/use-code-cli";
const sess = (name: string, extra: Partial<ProjectSession> = {}): ProjectSession => ({
  name,
  sessionId: `id-${name}`,
  cwd: CWD,
  status: "idle",
  hero: name.toUpperCase().slice(0, 5),
  ...extra,
});

const PROJECT = [
  sess("arch-review", { hero: "WANDA", lastPrompt: "Review grid spacing", branch: "main" }),
  sess("james-tunnel", { hero: "JAMES", status: "busy", branch: "tunnel-fix" }),
  sess("peter", { hero: "PETER", status: "idle", branch: "main" }),
  sess("po-use-code-cli", { hero: "SARAH", status: "waiting", waitingFor: "permission prompt" }),
  sess("shell-71", { hero: undefined, status: "shell" }),
];
const OTHER_PROJECT = sess("elsewhere", { cwd: "/repo/other" });

const sse = createSseTestSession();
// fetch / matchMedia / location are snapshotted and restored per case, and a
// case that leaves one changed fails here instead of in a later file.
const dom = isolateDom({ url: "http://localhost/" });
let originalNavigate: (href: string) => void;
let media: Record<string, boolean> = {};

const bootInitial = {
  success: true,
  data: { name: "peter", sessionId: "id-peter", cwd: CWD, entries: [], online: true, status: "idle", hero: "PETER" },
};

function installMatchMedia() {
  // Through the handle: the file's own setup is expected, not a leak.
  dom.setMatchMedia((query: string) => ({
    matches: !!media[query],
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }) as any);
}

const setUp = () => {
  // Each case is a fresh page load: no peers or scroll preference from earlier cases.
  appShellNavigations.length = 0;
  navigateToSpy = spyOn(appShell, "navigateTo").mockImplementation((href: string, options?: { restoreToBottom?: boolean }) => {
    appShellNavigations.push({ href, options });
  });
  forgetPeers();
  forgetAutoScroll();
  originalNavigate = navigate.to;
  // The location is reset per case by isolateDom (see `dom` above): earlier
  // tests click real links, and a leaked session path makes the strip treat the
  // chip under test as "already shown".
  media = {};
  installMatchMedia();
  sse.reset();
  dom.setFetch(sse.fetchMock(async () => ({ json: async () => bootInitial }) as any));
};
beforeEach(setUp);

const tearDown = async () => {
  // Many cases assert the first render, before any effect runs. Flush what
  // their mount effects started (stream connect, fetches) inside act, so it
  // cannot land after the case as a "not wrapped in act(...)" update.
  await act();
  cleanIt({ withoutJsdom: true });
  navigateToSpy?.mockRestore();
  navigate.to = originalNavigate;
  document.body.style.overflow = "";
};
afterEach(tearDown);
/** What isolateDom, afterEach and beforeEach do between two tests. */
const fresh = async () => {
  await tearDown();
  dom.restore();
  dom.setURL("http://localhost/");
  setUp();
};

/** The page's own stream (/my/api/session/events?peers=1) now carries the
 *  strip's peers, so the strip is fed from it rather than a second stream. */
function sessionStream() {
  const events = sse.fetchCalls.filter((c) => c.url.includes("/events"));
  for (let i = events.length - 1; i >= 0; i--) {
    if (/\/my\/api\/session\/events/.test(events[i]!.url)) {
      const idx = sse.fetchCalls.indexOf(events[i]!);
      return sse.streams[idx];
    }
  }
  return undefined;
}

async function mountWith(list: ProjectSession[]) {
  const utils = render(<SessionView name="peter" initial={bootInitial as any} />);
  await act();
  await act(() => {
    sessionStream()?.push({ success: true, data: { peers: list } });
  }, 20);
  return utils;
}

const focusOn = (target: () => Element | null) => until(() => expect(document.activeElement).toBe(target()));
/** The dialog takes the focus in a timer after it opens. Until then it could still take it from where a test puts it. */
const focusInDialog = () => until(() => expect(dialog()!.contains(document.activeElement)).toBe(true));

async function key(target: EventTarget, init: KeyboardEventInit) {
  const win = (document.defaultView ?? (globalThis as any).window) as any;
  const event = new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(() => {
    target.dispatchEvent(event);
  }, 10);
  return event;
}

const strip = (c: HTMLElement) =>
  c.querySelector("[data-switcher-strip]") as HTMLElement | null;
const dialog = () => document.querySelector('[role="dialog"]#session-switcher') as HTMLElement | null;
const openButton = (c: HTMLElement) => c.querySelector("[data-switcher-open]") as HTMLButtonElement;

describe("session switcher — SessionView integration", () => {
  it("switching session restores the transcript to the bottom, every time (3+ in a row)", async () => {
    const win = (globalThis as any).window;
    const scrolls: number[] = [];
    const originalScrollTo = win.scrollTo;
    win.scrollTo = (arg: any, y?: number) => scrolls.push(arg && typeof arg === "object" ? arg.top : y);
    // Fake timers for the WHOLE case: the landing is a deferred setTimeout,
    // and mount schedules one too. Enabling them after mount would leave that
    // earlier timer on the real queue, which an advance could never fire.
    // act() is the async form because a bare act() wait is a real timer,
    // which never resolves while timers are faked.
    jest["useFakeTimers"]();
    try {
      // The page is tall: "bottom" is a real number, not 0.
      Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 4321 });
      // Each round clicks a DIFFERENT chip: the page shown is "peter", and the
      // shell treats a switch to the session already shown as a no-op (no swap,
      // no remount), which is not what this case is about.
      const targets = ["id-arch-review", "id-james-tunnel", "id-shell-71"];
      const counts: number[] = [];
      for (const target of targets) {
        scrolls.length = 0;
        const { container } = render(<SessionView name="peter" initial={bootInitial as any} />);
        await act(async () => {});
        await act(async () => {
          sessionStream()?.push({ success: true, data: { peers: PROJECT } });
          jest.advanceTimersByTime(20);
        });
        const chip = container.querySelector(`[data-session-chip="${target}"]`) as HTMLAnchorElement;
        expect(chip, `the ${target} chip should be in the strip`).not.toBeNull();
        const noNav = (e: Event) => e.preventDefault();
        container.addEventListener("click", noNav, { capture: true });
        // Commit the click, then fire the landing it deferred (the advance
        // also drains the mount-time landing still on the fake queue).
        await act(async () => { chip.click(); });
        await act(async () => { jest.advanceTimersByTime(350); });
        container.removeEventListener("click", noNav, { capture: true });
        counts.push(scrolls.length);
        cleanIt({ withoutJsdom: true });
        jest.clearAllTimers();
      }
      // Every swap lands at the bottom (at least once), not just the first.
      expect(counts.map((n) => n > 0)).toEqual([true, true, true]);
      expect(scrolls.every((top) => top === 4321)).toBe(true);
    } finally {
      jest["useRealTimers"]();
      win.scrollTo = originalScrollTo;
    }
  });

  it("does not force the bottom when 'Auto-scroll to bottom' is unchecked", async () => {
    const win = (globalThis as any).window;
    const scrolls: number[] = [];
    const originalScrollTo = win.scrollTo;
    win.scrollTo = (arg: any, y?: number) => scrolls.push(arg && typeof arg === "object" ? arg.top : y);
    try {
      Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 4321 });
      // The user unchecked it...
      const { container } = await mountWith(PROJECT);
      const box = container.querySelector("#autoscroll") as HTMLInputElement;
      // The click updates state: fire it inside act or the update lands
      // outside and React warns "not wrapped in act".
      await act(() => box.click(), 10);
      expect(box.checked).toBe(false);
      // ...then switched session: the preference survives the remount, so the
      // new transcript is NOT pulled to the bottom.
      scrolls.length = 0;
      const chip = container.querySelector('[data-session-chip="id-james-tunnel"]') as HTMLAnchorElement;
      const noNav = (e: Event) => e.preventDefault();
      container.addEventListener("click", noNav, { capture: true });
      await act(() => chip.click(), 20);
      container.removeEventListener("click", noNav, { capture: true });
      cleanIt({ withoutJsdom: true });
      await mountWith(PROJECT);
      expect((document.querySelector("#autoscroll") as HTMLInputElement).checked).toBe(false);
      expect(scrolls).toEqual([]);
    } finally {
      win.scrollTo = originalScrollTo;
    }
  });

  it("never opens a second sessions stream: the strip rides the session stream", async () => {
    render(<SessionView name="x" initial={{ success: true, data: { name: "x", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    cleanIt({ withoutJsdom: true });
    await mountWith([sess("peter"), sess("arch-review")]);
    // The only /events call is the page's own session stream, asking for peers.
    const events = sse.fetchCalls.filter((c) => c.url.includes("/events"));
    expect(events.some((c) => c.url.includes("/my/api/sessions/events"))).toBe(false);
    const own = events.find((c) => c.url.includes("/my/api/session/events"));
    expect(own?.url).toContain("peers=1");
    expect(own?.init?.method).toBe("POST");
  });

  it("renders the strip for two same-project sessions, as the first row of the bottom region", async () => {
    const { container } = await mountWith([sess("peter"), sess("arch-review"), OTHER_PROJECT]);
    const nav = strip(container);
    expect(nav).not.toBeNull();
    const region = container.querySelector('[role="region"][aria-label="Session controls"]');
    // The region is a full-bleed fixed bar; its single child is the centered
    // wrapper that lines the controls up with the message window.
    expect(region?.firstElementChild?.firstElementChild).toBe(nav);
    // Other projects never leak into the strip.
    expect(nav?.textContent).not.toContain("elsewhere");
    expect(nav?.querySelectorAll("li")).toHaveLength(2);
  });

  it("one current chip, in stable name order, each linked by its encoded id", () => inTurn({
    "marks exactly one chip as the current page, in stable name order": async () => {
      const { container } = await mountWith([...PROJECT].reverse());
      const nav = strip(container)!;
      const current = nav.querySelectorAll('[aria-current="page"]');
      expect(current).toHaveLength(1);
      expect(current[0]?.getAttribute("aria-label")).toContain("current session");
      expect(current[0]?.textContent).toContain("peter");
      const titles = Array.from(nav.querySelectorAll("li a")).map((a) => a.getAttribute("title") ?? "");
      // A waiting chip has no room for the reason, so its hover title carries it.
      expect(titles.map((t) => t.split(" — ")[0])).toEqual(["arch-review", "james-tunnel", "peter", "po-use-code-cli", "shell-71"]);
      expect(titles.find((t) => t.startsWith("po-use-code-cli"))).toBe(
        // No pty job in the fixture: the title says where to answer instead.
        "po-use-code-cli — Needs you: Waiting for approval in the terminal · permission prompt. Started outside use-code-cli, answer in its own terminal",
      );
    },
    "links chips to /my/session/<encoded sessionId>": async () => {
      const { container } = await mountWith([sess("peter"), sess("a b", { sessionId: "id/with space" })]);
      const hrefs = Array.from(strip(container)!.querySelectorAll("li a")).map((a) => a.getAttribute("href"));
      expect(hrefs).toContain("/my/session/id%2Fwith%20space");
      expect(hrefs).toContain("/my/session/id-peter");
    },
  }, fresh));

  it("chip clicks: the current one does nothing, another switches, a modified one stays a link", () => inTurn({
    "clicking the current chip is a no-op: no navigation, no fetch, no pending highlight": async () => {
      const visits: string[] = [];
      navigate.to = (href) => visits.push(href);
      const { container } = await mountWith(PROJECT);
      const before = sse.fetchCalls.length;
      const chip = strip(container)!.querySelector('[data-session-chip="id-peter"]') as HTMLAnchorElement;
      expect(chip.getAttribute("aria-current")).toBe("page");
      const event = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      await act(() => { chip.dispatchEvent(event); }, 20);
      // The link is cancelled, so neither the shell nor a new page is reached.
      expect(event.defaultPrevented).toBe(true);
      expect(visits).toEqual([]);
      expect(sse.fetchCalls.length).toBe(before);
      // Still the same page: one current chip, no pending one.
      expect(strip(container)!.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    },
    "clicking a different chip still switches (and keeps the pending highlight)": async () => {
      dom.allowLeak("location"); // this case navigates on purpose; the URL is restored after it
      const visits: string[] = [];
      navigate.to = (href) => visits.push(href);
      const { container } = await mountWith(PROJECT);
      const chip = strip(container)!.querySelector('[data-session-chip="id-arch-review"]') as HTMLAnchorElement;
      const event = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      await act(() => { chip.dispatchEvent(event); }, 20);
      // Not cancelled: the shell intercepts the link and navigates in place.
      expect(event.defaultPrevented).toBe(false);
      expect(visits).toEqual([]);
      // The clicked chip takes the highlight at once while the swap is pending.
      expect(strip(container)!.querySelector('[aria-current="page"]')!.getAttribute("data-session-chip")).toBe("id-arch-review");
    },
    "modified clicks on the current chip stay normal links (open in a tab)": async () => {
      dom.allowLeak("location"); // this case navigates on purpose; the URL is restored after it
      const visits: string[] = [];
      navigate.to = (href) => visits.push(href);
      const { container } = await mountWith(PROJECT);
      const chip = strip(container)!.querySelector('[data-session-chip="id-peter"]') as HTMLAnchorElement;
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
        const event = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
        await act(() => { chip.dispatchEvent(event); }, 10);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(visits).toEqual([]);
    },
  }, fresh));

  it("says 'Needs you' in words for a waiting session (not colour only)", async () => {
    const { container } = await mountWith(PROJECT);
    const chip = strip(container)!.querySelector('[data-session-chip="id-po-use-code-cli"]')!;
    expect(chip.getAttribute("aria-label")).toContain("Needs you: Waiting for approval in the terminal");
    expect(chip.className).toContain("border-orange");
    expect(openButton(container).getAttribute("aria-label")).toBe("Sessions and commands, 5 sessions, 1 needs you");
  });

  it("shows the branch of the current session on the project line", async () => {
    const { container } = await mountWith(PROJECT);
    const line = container.querySelector("[data-project-line]")!;
    expect(line.textContent).toContain("PETER");
    expect(line.textContent).toContain("⎇ main");
  });

  it("opens a labelled modal from the count button; Esc closes and focus returns", async () => {
    const { container } = await mountWith(PROJECT);
    const trigger = openButton(container);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    trigger.focus();
    await act(() => trigger.click(), 10);
    const dlg = dialog()!;
    expect(dlg).not.toBeNull();
    expect(dlg.getAttribute("aria-modal")).toBe("true");
    const labelId = dlg.getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelId)?.textContent).toBe("Sessions and commands");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
    // Mobile: focus lands on the selected tab, not search (PO Q5). It moves in
    // a deferred timer.
    await until(() => expect(document.activeElement?.getAttribute("role")).toBe("tab"));

    await key(document, { key: "Escape" });
    expect(dialog()).toBeNull();
    await focusOn(() => trigger);
    expect(document.body.style.overflow).toBe("");
  });

  it("focus goes back to the opener, or to a visible trigger when there was none", () => inTurn({
    "returns focus to the opener after a pointer open that left <body> focused (Esc + backdrop)": async () => {
      const { container } = await mountWith(PROJECT);
      const trigger = openButton(container);
      for (const close of ["esc", "backdrop"] as const) {
        (document.activeElement as HTMLElement | null)?.blur?.();
        expect(document.activeElement).toBe(document.body);
        // Safari: a pointer click does not focus the button.
        await act(() => trigger.click(), 10);
        expect(dialog()).not.toBeNull();
        await focusInDialog();
        if (close === "esc") {
          await key(document, { key: "Escape" });
        } else {
          const win = document.defaultView as any;
          const backdrop = document.querySelector("[data-switcher-backdrop]")!;
          await act(() => {backdrop.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }))}, 10);
        }
        expect(dialog()).toBeNull();
        await focusOn(() => trigger);
      }
    },
    "returns focus to the strip count button when it was the (unfocused) opener": async () => {
      const { container } = await mountWith(PROJECT);
      const sw = openButton(container);
      (document.activeElement as HTMLElement | null)?.blur?.();
      await act(() => sw.click(), 10);
      await focusInDialog();
      await key(document, { key: "Escape" });
      await focusOn(() => sw);
    },
    "falls back to a visible trigger after Alt+K from <body>": async () => {
      const { container } = await mountWith(PROJECT);
      (document.activeElement as HTMLElement | null)?.blur?.();
      await key(document.body, { code: "KeyK", key: "˚", altKey: true });
      expect(dialog()).not.toBeNull();
      await focusInDialog();
      await key(document, { key: "Escape" });
      // The strip count button is the only trigger left on the page.
      await focusOn(() => openButton(container));
    },
  }, fresh));

  it("opens as a centred dialog with search focused on desktop", async () => {
    media["(min-width: 1024px)"] = true;
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    expect(dialog()?.getAttribute("data-variant")).toBe("dialog");
    await until(() => expect((document.activeElement as HTMLInputElement | null)?.type).toBe("search"));
  });

  it("a Create session icon links to this project's create page, next to Close", () => inTurn({
    "desktop header: a Create session icon links to the create page for this project, between the filter tabs and Esc, all three in one box style": async () => {
      media["(min-width: 1024px)"] = true;
      const { container } = await mountWith(PROJECT);
      await act(() => openButton(container).click(), 10);
      const dlg = dialog()!;
      const link = dlg.querySelector('a[aria-label="Create session"]') as HTMLAnchorElement;
      expect(link).not.toBeNull();
      expect(link.getAttribute("href")).toBe(`/my/sessions/new?project=${encodeURIComponent(CWD)}`);
      // Same icon and label as the Sessions / Project pages' "Create session" link.
      expect(link.getAttribute("title")).toBe("Create session");
      expect(link.querySelector("svg path")?.getAttribute("d")).toBe("M21 12V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v16l4-4h6");
      // Order: All / Needs you tabs, then Create session, then Esc (user ask).
      const tablist = dlg.querySelector("[role=tablist]")!;
      const close = dlg.querySelector('button[aria-label="Close"]')!;
      expect(tablist.nextElementSibling).toBe(link);
      expect(link.nextElementSibling).toBe(close);
      // One look for all three (user: "三個不一樣的 design, 很不搭"): the same
      // 44px bordered surface box, same radius, same hover fill.
      const box = ["h-11", "rounded-lg", "border", "border-border", "bg-surface"];
      for (const el of [tablist, link, close]) {
        const cls = el.className.split(/\s+/);
        for (const c of box) expect(cls).toContain(c);
      }
      for (const el of [link, close]) {
        const cls = el.className.split(/\s+/);
        for (const c of ["hover:bg-shell", "hover:text-text-primary", "text-text-muted"]) expect(cls).toContain(c);
      }
      expect(link.className.split(/\s+/)).toContain("w-11");
      expect(close.className.split(/\s+/)).toContain("min-w-11");
      // No key-cap styling left on Esc (no shadow, no inner border box).
      const cap = close.querySelector("kbd")!;
      expect(cap.className).not.toContain("border");
      expect(cap.className).not.toContain("shadow");
      for (const tab of tablist.querySelectorAll("[role=tab]")) {
        expect(tab.className.split(/\s+/)).toContain("h-full");
      }
    },
    "sheet header: the Create session icon sits next to Close": async () => {
      const { container } = await mountWith(PROJECT);
      await act(() => openButton(container).click(), 10);
      const dlg = dialog()!;
      expect(dlg.getAttribute("data-variant")).toBe("sheet");
      const link = dlg.querySelector('a[aria-label="Create session"]') as HTMLAnchorElement;
      expect(link.getAttribute("href")).toBe(`/my/sessions/new?project=${encodeURIComponent(CWD)}`);
      expect((link.nextElementSibling as HTMLElement).getAttribute("aria-label")).toBe("Close");
    },
  }, fresh));

  it("keeps Shift+Tab inside the dialog when 'Needs you' is selected (desktop)", async () => {
    media["(min-width: 1024px)"] = true;
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    const dlg = dialog()!;
    await focusInDialog();
    const needsTab = dlg.querySelector("#session-switcher-tab-needs") as HTMLButtonElement;
    await act(() => needsTab.click(), 10);
    expect(needsTab.getAttribute("aria-selected")).toBe("true");
    // The inactive "All" tab is tabIndex=-1, so "Needs you" is the first stop
    // the trap wraps from (the Create session link follows the tabs).
    expect(dlg.querySelector("#session-switcher-tab-all")?.getAttribute("tabindex")).toBe("-1");
    const first = needsTab;
    first.focus();
    const ev = await key(first, { key: "Tab", shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    // Wrapped to the last focusable element: the last card's Stop button,
    // which follows its card link in Tab order.
    const links = dlg.querySelectorAll("[data-session-card]");
    const lastWrap = links[links.length - 1]!.parentElement!;
    await focusOn(() => lastWrap.querySelector("[data-card-stop]"));
    // Tab from the last stop wraps forward to the first.
    const fwd = await key(document.activeElement!, { key: "Tab" });
    expect(fwd.defaultPrevented).toBe(true);
    await focusOn(() => first);
    // And the Create session link is the next stop after "Needs you".
    const next = [...dlg.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input, [tabindex]")].filter((e) => e.tabIndex >= 0);
    expect(next[next.indexOf(first as HTMLElement) + 1]).toBe(dlg.querySelector<HTMLElement>('a[aria-label="Create session"]')!);
  });

  it("shows distinct chip labels for names that differ only by suffix", async () => {
    const { container } = await mountWith([
      sess("use-code-cli-0f", { sessionId: "id-peter" }),
      sess("use-code-cli-83"),
      sess("use-code-cli-worktree-session-0f", { sessionId: "w0" }),
      sess("use-code-cli-worktree-session-83", { sessionId: "w8" }),
    ]);
    const labels = Array.from(strip(container)!.querySelectorAll("li a")).map((a) => ({
      text: a.querySelector("[data-chip-name]")?.textContent,
      title: a.getAttribute("title"),
      aria: a.getAttribute("aria-label") || "",
    }));
    expect(new Set(labels.map((l) => l.text)).size).toBe(4);
    expect(labels.map((l) => l.text)).toContain("use-code-cli-0f");
    const long = labels.find((l) => l.title === "use-code-cli-worktree-session-83")!;
    expect(long.text).toBe("use-code…sion-83");
    // Full name stays in title and the accessible name.
    expect(long.aria.startsWith("use-code-cli-worktree-session-83 — ")).toBe(true);
  });

  it("Alt+K opens the switcher and Alt+← / Alt+→ navigate, but not while typing", async () => {
    const visits: string[] = [];
    navigate.to = (href) => visits.push(href);
    const { container } = await mountWith(PROJECT);
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    await key(document.body, { code: "ArrowLeft", key: "ArrowLeft", altKey: true });
    expect(visits).toEqual(["/my/session/id-po-use-code-cli", "/my/session/id-james-tunnel"]);

    // Exact modifier only; Ctrl+Arrow (macOS Mission Control space switch) is
    // ignored, as are the other combinations and the old Alt+[ / Alt+].
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true, shiftKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true, ctrlKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true, metaKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight" });
    await key(document.body, { code: "BracketRight", key: "‘", altKey: true });
    expect(visits).toHaveLength(2);

    // Typing: Ctrl+Arrow stays the textarea's word jump.
    const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
    const wordJump = await key(textarea, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    expect(wordJump.defaultPrevented).toBe(false);
    expect(visits).toHaveLength(2);
    await key(textarea, { code: "KeyK", key: "˚", altKey: true });
    expect(dialog()).toBeNull();
    await key(document.body, { code: "KeyK", key: "˚", altKey: true });
    expect(dialog()).not.toBeNull();
  });

  it("Alt+1…9 and Alt+0 jump by strip order, not while typing", () => inTurn({
    "Alt+1…9 / Alt+0 jump to the Nth session in strip order, but not while typing": async () => {
      const visits: string[] = [];
      navigate.to = (href) => visits.push(href);
      const { container } = await mountWith(PROJECT);
      // Strip order is stable by name: arch-review, james-tunnel, peter,
      // po-use-code-cli, shell-71.
      await key(document.body, { code: "Digit1", key: "¡", altKey: true });
      await key(document.body, { code: "Digit2", key: "™", altKey: true });
      expect(visits).toEqual(["/my/session/id-arch-review", "/my/session/id-james-tunnel"]);
      // The digit of the session already shown is a no-op (no remount, no scroll).
      await key(document.body, { code: "Digit3", key: "£", altKey: true });
      expect(visits).toHaveLength(2);

      // Beyond the list, no session to jump to.
      await key(document.body, { code: "Digit0", key: "º", altKey: true });
      expect(visits).toHaveLength(2);

      // Exact modifier only.
      await key(document.body, { code: "Digit2", key: "@", altKey: true, ctrlKey: true });
      await key(document.body, { code: "Digit2", key: "2" });
      expect(visits).toHaveLength(2);

      // Typing a digit (or Alt+digit) belongs to the textarea.
      const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
      await key(textarea, { code: "Digit2", key: "™", altKey: true });
      expect(visits).toHaveLength(2);
    },
    "Alt+0 reaches the tenth session": async () => {
      const visits: string[] = [];
      navigate.to = (href) => visits.push(href);
      const ten = Array.from({ length: 10 }, (_, i) => sess(`s${String(i).padStart(2, "0")}`));
      await mountWith(ten);
      await key(document.body, { code: "Digit0", key: "º", altKey: true });
      expect(visits).toEqual(["/my/session/id-s09"]);
    },
  }, fresh));

  it("Alt+←/→ selects cards instead of navigating sessions while the switcher is open", async () => {
    const visits: string[] = [];
    navigate.to = (href) => visits.push(href);
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    expect(dialog()).not.toBeNull();
    await focusInDialog();
    await key(document.activeElement ?? document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    await key(document.activeElement ?? document.body, { code: "ArrowLeft", key: "ArrowLeft", altKey: true });
    expect(visits).toEqual([]);
    // T32: the step rings a card and focus sits in the filter (Chrome never
    // focuses the href-less card links).
    expect(document.querySelector("[data-card-selected]")).not.toBeNull();
    await until(() => expect(document.activeElement?.id).toBe("session-switcher-search"));

    // Closed again: Alt+→ is page-level next session once more.
    await key(document, { key: "Escape" });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    expect(visits).toEqual(["/my/session/id-po-use-code-cli"]);
  });

  it("the strip hides while typing on a coarse pointer only", () => inTurn({
    "hides the strip while the chat textarea is focused on a coarse pointer": async () => {
      media["(pointer: coarse)"] = true;
      const { container } = await mountWith(PROJECT);
      const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
      await act(() => textarea.focus(), 10);
      expect(strip(container)?.className).toContain("hidden");
      await act(() => textarea.blur(), 10);
      expect(strip(container)?.className).not.toContain("hidden");
    },
    "keeps the strip while typing with a fine pointer": async () => {
      const { container } = await mountWith(PROJECT);
      const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
      await act(() => textarea.focus(), 10);
      expect(strip(container)?.className).not.toContain("hidden");
    },
  }, fresh));

  it("keeps the button when the stream has no peers, and opens no stream of its own", async () => {
    const urls: string[] = [];
    dom.setFetch(mock(async (url: string) => {
      urls.push(String(url));
      if (String(url).includes("/events")) return new Response(null, { status: 204 });
      return { json: async () => bootInitial } as any;
    }) as any);
    const { container } = render(<SessionView name="peter" initial={bootInitial as any} />);
    await act(() => {}, 20);
    expect(container.querySelector("[data-switcher-placeholder]")).toBeNull();
    expect(strip(container)?.contains(openButton(container))).toBe(true);
    // The page's session stream owns reconnection: that one and no other.
    expect(urls.filter((u) => u.includes("/events")).map((u) => u.split("?")[0])).toEqual(["/my/api/session/events"]);
  });
});

describe("SessionSwitcher content", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  const renderOpen = () =>
    render(
      <SessionSwitcher open onClose={() => {}} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />,
    );
  const cards = () => Array.from(document.querySelectorAll("[data-session-card]"));
  const tab = (name: string) =>
    Array.from(document.querySelectorAll('[role="tab"]')).find((t) => t.textContent?.startsWith(name)) as HTMLButtonElement;

  it("a selection drag holds the panel's scroll; any other press does not", () => inTurn({
    "a selection drag in the list does not scroll the panel, and releasing restores normal scrolling": async () => {
      renderOpen();
      await act();
      const panel = document.querySelector("#session-switcher-panel") as HTMLElement;
      const card = cards()[0]!;
      // Pretend the list is scrolled a bit and taller than the viewport.
      Object.defineProperty(panel, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(panel, "clientHeight", { configurable: true, value: 200 });
      panel.scrollTop = 100;

      const win = (globalThis as any).window;
      const down = new win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      card.dispatchEvent(down);
      // The browser auto-scrolls a container while a selection drag runs past
      // its edge: that is a scroll event without any wheel/touch gesture.
      panel.scrollTop = 350;
      panel.dispatchEvent(new win.Event("scroll"));
      expect(panel.scrollTop).toBe(100);

      // Releasing ends the gesture: the panel scrolls normally again
      // (wheel, touch and keyboard scrolling are never held).
      win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
      panel.scrollTop = 420;
      panel.dispatchEvent(new win.Event("scroll"));
      expect(panel.scrollTop).toBe(420);
    },
    "a non-left press does not hold the panel": async () => {
      renderOpen();
      await act();
      const panel = document.querySelector("#session-switcher-panel") as HTMLElement;
      const win = (globalThis as any).window;
      panel.scrollTop = 50;
      cards()[0]!.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }));
      panel.scrollTop = 200;
      panel.dispatchEvent(new win.Event("scroll"));
      expect(panel.scrollTop).toBe(200);
    },
  }, fresh));

  it("a card click: navigates and closes, but not onto the page shown, a selection, or a modified click", () => inTurn({
    "a plain card click navigates through the app shell to the session href": async () => {
      dom.allowLeak("location"); // the anchor's default action follows href too
      renderOpen();
      await act();
      // data-session-card sits on the anchor itself (the wrapper is data-card-wrap).
      expect(cards()[0]!.tagName).toBe("A");
      const card = cards()[0]! as HTMLAnchorElement;
      document.getSelection()?.removeAllRanges();
      const ev = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      card.dispatchEvent(ev);
      // The shell swaps the page in place and lands the transcript at the bottom.
      expect(ev.defaultPrevented).toBe(false);
      // Same href the strip chip and the shortcuts use for this session.
      expect(appShellNavigations).toEqual([
        { href: "/my/session/id-arch-review", options: { restoreToBottom: true } },
      ]);
    },
    "a card click that navigates also closes the overlay": async () => {
      dom.allowLeak("location"); // the anchor's default action follows href too
      const onClose = mock(() => {});
      render(
        <SessionSwitcher open onClose={onClose} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      const card = cards()[0]! as HTMLAnchorElement;
      document.getSelection()?.removeAllRanges();
      card.dispatchEvent(new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      expect(appShellNavigations.map((n) => n.href)).toEqual(["/my/session/id-arch-review"]);
      expect(onClose).toHaveBeenCalledTimes(1);
    },
    "clicking the card of the page already shown closes the overlay without navigating": async () => {
      dom.allowLeak("location"); // the anchor's default action follows href too
      const onClose = mock(() => {});
      render(
        <SessionSwitcher open onClose={onClose} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      // cur is peter: the current card is the one marked aria-current.
      const currentCard = cards().find((c) => c.getAttribute("aria-current") === "page") as HTMLAnchorElement;
      expect(currentCard.getAttribute("data-session-card")).toBe("id-peter");
      document.getSelection()?.removeAllRanges();
      currentCard.dispatchEvent(new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      expect(appShellNavigations).toEqual([]);
      expect(onClose).toHaveBeenCalledTimes(1);
    },
    "a click with a non-empty selection does not navigate and is defaultPrevented": async () => {
      const onClose = mock(() => {});
      render(
        <SessionSwitcher open onClose={onClose} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      const card = cards()[0]!;
      const range = document.createRange();
      range.selectNodeContents(card);
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      expect(sel.toString().length).toBeGreaterThan(0);
      const ev = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      const notCancelled = card.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(notCancelled).toBe(false);
      // The selection is kept, nothing asked the shell to navigate, and the
      // overlay stays open so the selected text is not thrown away.
      expect(appShellNavigations).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();
      sel.removeAllRanges();
    },
    "a modified click stays a normal link even with a selection (open in a tab)": async () => {
      dom.allowLeak("location"); // this case navigates on purpose; the URL is restored after it
      renderOpen();
      await act();
      const card = cards()[0]!;
      const range = document.createRange();
      range.selectNodeContents(card);
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const ev = new (document.defaultView as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
      card.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      sel.removeAllRanges();
    },
  }, fresh));

  it("cards are not draggable: dragging selects their text instead of starting a link drag", async () => {
    renderOpen();
    await act();
    // The link covers the whole card, and anchors are natively draggable, so a
    // drag over the card text would move a link instead of selecting it.
    expect(cards().length).toBeGreaterThan(0);
    for (const card of cards()) expect(card.getAttribute("draggable")).toBe("false");
  });

  it("lists all sessions with one 'Current' card", async () => {
    renderOpen();
    await act();
    expect(cards()).toHaveLength(5);
    const current = document.querySelectorAll('[data-session-card][aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toContain("Current");
    expect(document.body.textContent).toContain("No prompt yet");
    expect(document.body.textContent).toContain("no hero · Shell");
  });

  it("the Needs you tab filters to waiting sessions, or says nothing waits", () => inTurn({
    "filters to waiting sessions on the Needs you tab": async () => {
      renderOpen();
      await act();
      await act(() => tab("Needs you").click(), 10);
      expect(tab("Needs you").getAttribute("aria-selected")).toBe("true");
      expect(cards().map((c) => c.getAttribute("data-session-card"))).toEqual(["id-po-use-code-cli"]);
      // P3: the reason has its own line; the status line keeps the word.
      expect(cards()[0]?.textContent).toContain("SARAH · Needs you");
      expect(cards()[0]?.querySelector("[data-waiting-reason]")?.textContent).toBe("Waiting for approval in the terminal");
    },
    "says nothing needs you when no session waits": async () => {
      render(
        <SessionSwitcher open onClose={() => {}} list={[sess("peter"), sess("a")]} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      await act(() => tab("Needs you").click(), 10);
      expect(document.body.textContent).toContain("Nothing needs you right now.");
    },
  }, fresh));

  it("tabs: arrow keys switch them, with a soft focus ring on the sheet", () => inTurn({
    "uses a soft 1px focus ring on tabs": async () => {
      renderOpen();
      await act(undefined, 10);
      const check = () => {
        for (const t of Array.from(document.querySelectorAll('[role="tab"]'))) {
          const cls = t.className.split(/\s+/);
          expect(cls).toContain("focus-visible:ring-1");
          expect(cls).not.toContain("focus-visible:ring-2");
        }
      };
      check();
      await act(() => tab("Needs you").click(), 10);
      check();
    },
    "switches tabs with the arrow keys": async () => {
      renderOpen();
      await act(undefined, 10);
      await key(tab("All"), { key: "ArrowRight" });
      expect(tab("Needs you").getAttribute("aria-selected")).toBe("true");
      await key(tab("Needs you"), { key: "ArrowLeft" });
      expect(tab("All").getAttribute("aria-selected")).toBe("true");
    },
  }, fresh));

  it("Alt+←/→ selects cards in rendered order, wrapping; Enter target is the focused card", async () => {
    renderOpen();
    await act(undefined, 10);
    const ids = cards().map((c) => c.getAttribute("data-session-card"));
    // T32: the selection is the ring; focus moves to the filter on every step.
    const focused = () => document.querySelector("[data-card-selected]")?.getAttribute("data-session-card");
    const nav = (code: "ArrowLeft" | "ArrowRight") =>
      key(document.activeElement ?? document.body, { code, key: code, altKey: true });

    await focusInDialog();
    tab("All").focus();
    const first = await nav("ArrowRight");
    expect(first.defaultPrevented).toBe(true);
    expect(focused()).toBe(ids[0]);
    await until(() => expect(document.activeElement?.id).toBe("session-switcher-search"));
    await nav("ArrowRight");
    expect(focused()).toBe(ids[1]);
    await nav("ArrowLeft");
    await nav("ArrowLeft");
    expect(focused()).toBe(ids[ids.length - 1]);
    await nav("ArrowRight");
    expect(focused()).toBe(ids[0]);

    // Only Alt alone: Alt+Shift, Alt+Ctrl and Alt+Up/Down are not bound.
    await key(document.activeElement!, { code: "ArrowRight", key: "ArrowRight", altKey: true, shiftKey: true });
    await key(document.activeElement!, { code: "ArrowRight", key: "ArrowRight", altKey: true, ctrlKey: true });
    await key(document.activeElement!, { code: "ArrowDown", key: "ArrowDown", altKey: true });
    expect(focused()).toBe(ids[0]);
  });

  it("the selected card is visibly ringed, until the tab or the query changes", () => inTurn({
    "Alt+←/→ visibly rings the selected card (not just :focus-visible), moving with each press": async () => {
      renderOpen();
      await act(undefined, 10);
      const ids = cards().map((c) => c.getAttribute("data-session-card"));
      const selected = () => document.querySelector('[data-session-card][data-card-selected]');
      const selectedId = () => selected()?.getAttribute("data-session-card");
      const nav = (code: "ArrowLeft" | "ArrowRight") =>
        key(document.activeElement ?? document.body, { code, key: code, altKey: true });

      // Nothing is selected before the first Alt+Arrow.
      expect(selected()).toBeNull();
      expect(document.querySelectorAll("[data-card-selected]")).toHaveLength(0);

      tab("All").focus();
      await nav("ArrowRight");
      expect(selectedId()).toBe(ids[0]);
      // The ring class is unconditional (not focus-visible-gated).
      expect(selected()!.className.split(/\s+/)).toContain("ring-2");
      expect(selected()!.className).toContain("ring-accent-collaboration");
      expect(selected()!.hasAttribute("data-card-selected")).toBe(true);

      await nav("ArrowRight");
      expect(selectedId()).toBe(ids[1]);
      expect(document.querySelectorAll('[data-session-card][data-card-selected]')).toHaveLength(1);

      await nav("ArrowLeft");
      expect(selectedId()).toBe(ids[0]);

      // Wraps backwards from the first card to the last.
      await nav("ArrowLeft");
      expect(selectedId()).toBe(ids[ids.length - 1]);
    },
    "drops the selection ring when the tab or the search query changes": async () => {
      renderOpen();
      await act(undefined, 10);
      const selected = () => document.querySelector('[data-session-card][data-card-selected]');
      await focusInDialog();
      tab("All").focus();
      await key(document.activeElement ?? document.body, { code: "ArrowRight", key: "ArrowRight", altKey: true });
      expect(selected()).not.toBeNull();

      await act(() => tab("Needs you").click(), 10);
      expect(selected()).toBeNull();
    },
  }, fresh));

  it("Alt+→ from the search field selects the first card, and Alt+← on a tab does not switch tabs", async () => {
    media["(min-width: 1024px)"] = true;
    renderOpen();
    await act(undefined, 10);
    const search = document.querySelector('input[type="search"]') as HTMLInputElement;
    await focusInDialog();
    search.focus();
    await key(search, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    expect(document.querySelector("[data-card-selected]")!.getAttribute("data-session-card")).toBe("id-arch-review");
    await focusOn(() => search);

    tab("All").focus();
    await key(tab("All"), { code: "ArrowRight", key: "ArrowRight", altKey: true });
    expect(tab("All").getAttribute("aria-selected")).toBe("true");
  });

  it("searches by name, hero, branch and prompt, with a no-match message", async () => {
    renderOpen();
    await act(undefined, 10);
    const input = document.querySelector('input[type="search"]') as HTMLInputElement;
    const type = async (value: string) => {
      const win = input.ownerDocument.defaultView as any;
      await act(() => {
        input.value = value;
        input.dispatchEvent(new win.Event("input", { bubbles: true }));
      }, 10);
    };
    await type("wanda");
    expect(cards().map((c) => c.getAttribute("data-session-card"))).toEqual(["id-arch-review"]);
    await type("tunnel-fix");
    expect(cards().map((c) => c.getAttribute("data-session-card"))).toEqual(["id-james-tunnel"]);
    await type("grid spacing");
    expect(cards()).toHaveLength(1);
    await type("zzz");
    expect(cards()).toHaveLength(0);
    expect(document.body.textContent).toContain("No sessions match “zzz”.");
  });

  it("closes from the backdrop", async () => {
    const onClose = mock(() => {});
    render(<SessionSwitcher open onClose={onClose} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />);
    await act();
    const backdrop = document.querySelector("[data-switcher-backdrop]")!;
    const win = document.defaultView as any;
    await act(() => {backdrop.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }))}, 10);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the loading state", async () => {
    render(<SessionSwitcher open onClose={() => {}} list={[]} cur={cur} state="loading" now={null} cwd={CWD} />);
    await act();
    expect(document.body.textContent).toContain("Loading sessions…");
  });
});

describe("switcher button carries no terminal chrome", () => {
  const cur = { sessionId: "id-peter" };
  const render = (props: Partial<React.ComponentProps<typeof SwitcherStrip>> = {}) =>
    renderToStaticMarkup(
      <SwitcherStrip list={[sess("peter"), sess("arch-review")]} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} {...props} />,
    );

  it("the terminal shows as the card's chip only, never on the strip's button", () => inTurn({
    "renders no pty chip and is named for what it opens": () => {
      const html = render();
      expect(html).not.toContain("chat-pty-chip");
      expect(html).not.toContain("terminal");
      expect(html).toContain('aria-label="Sessions and commands, 2 sessions"');
      expect(html).toContain('aria-haspopup="dialog"');
    },
    "says nothing about a terminal even when the session is pty-launched": () => {
      // The per-chip badge is the only terminal cue; the button stays untouched.
      const html = renderToStaticMarkup(
        <SwitcherStrip list={[sess("peter", { launchedBy: "pty" }), sess("arch-review")]} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} />,
      );
      expect(html).not.toContain("chat-pty-chip");
      expect(html).not.toContain("started from a terminal");
      expect(html).toContain('data-launched-by="pty"');
    },
    "card header shows the compact pty chip only for a pty-launched session, aria-hidden": () => {
      const pty = renderToStaticMarkup(<SessionCard s={sess("peter", { launchedBy: "pty" })} current={false} now={null} />);
      const plain = renderToStaticMarkup(<SessionCard s={sess("arch-review")} current={false} now={null} />);
      expect(pty).toContain('data-launched-by="pty"');
      expect(pty).toContain('aria-hidden="true"');
      expect(pty).toContain("⌨");
      expect(plain).not.toContain("data-launched-by");
      expect(plain).not.toContain("⌨");
    },
  }));

});

describe("hydration determinism", () => {
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const list = [sess("peter", { updatedAt: recent }), sess("arch-review", { updatedAt: recent })];
  const cur = { sessionId: "id-peter" };

  it("renders no relative time in SSR markup", () => {
    const strip = renderToStaticMarkup(
      <SwitcherStrip list={list} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} />,
    );
    const card = renderToStaticMarkup(<SessionCard s={list[1]!} current={false} now={null} />);
    expect(strip).not.toMatch(/\b5m\b|ago/);
    expect(card).not.toMatch(/\b5m\b|ago/);
  });

  it("renders no session chips and no dialog in the server-rendered page without peers", () => {
    const html = renderToStaticMarkup(<SessionView name="peter" initial={bootInitial as any} />);
    expect(html).toContain("data-switcher-placeholder");
    expect(html).not.toContain("data-session-chip");
    expect(html).not.toContain('role="dialog"');
  });

  it("shows relative time once the clock is known", async () => {
    const { container } = render(<SessionCard s={list[1]!} current={false} now={Date.now()} />);
    await act();
    expect(container.textContent).toContain("5m");
    expect(container.querySelector("a")?.getAttribute("aria-label")).toContain("5m ago");
  });
});

describe("round-2 polish", () => {
  const cur = { sessionId: "id-peter", name: "peter" };

  it("the strip fades only when it overflows and is not at its end", () => inTurn({
    "P1 shouldFade: only when overflowing and not scrolled to the end": () => {
      expect(shouldFade(300, 300, 0)).toBe(false); // fits
      expect(shouldFade(300.5, 300, 0)).toBe(false); // sub-pixel rounding
      expect(shouldFade(600, 300, 0)).toBe(true); // overflows, more to the right
      expect(shouldFade(600, 300, 150)).toBe(true);
      expect(shouldFade(600, 300, 300)).toBe(false); // at the end
      expect(shouldFade(600, 0, 0)).toBe(false); // hidden (typing)
    },
    "P1 strip toggles the fade from real overflow, re-checked on scroll/resize": async () => {
      const list = [sess("peter"), sess("a"), sess("b")]; // well under the old >6 rule
      const { container } = render(
        <SwitcherStrip list={list} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} />,
      );
      await act();
      const ul = container.querySelector("ul") as HTMLUListElement;
      const metrics = { scrollWidth: 300, clientWidth: 300, scrollLeft: 0 };
      for (const k of ["scrollWidth", "clientWidth", "scrollLeft"] as const) {
        Object.defineProperty(ul, k, { configurable: true, get: () => metrics[k], set: (v) => { metrics[k] = v; } });
      }
      const win = ul.ownerDocument.defaultView as any;
      const fire = async (target: EventTarget, type: string) => {
        await act(() => { target.dispatchEvent(new win.Event(type)); }, 5);
      };
      await fire(win, "resize");
      expect(ul.hasAttribute("data-fade")).toBe(false);
      expect(ul.className).not.toContain("mask-image");

      metrics.scrollWidth = 620; // e.g. 390px viewport, 208px chips
      await fire(win, "resize");
      expect(ul.hasAttribute("data-fade")).toBe(true);
      expect(ul.className).toContain("[mask-image:");

      metrics.scrollLeft = 320; // scrolled to the end
      await fire(ul, "scroll");
      expect(ul.hasAttribute("data-fade")).toBe(false);
    },
  }, fresh));

  it("names are middle-truncated to each surface's budget, with the full name in the title", () => inTurn({
    "P2 card names are middle-truncated with the full name in title": async () => {
      const long = sess("use-code-cli-fixture-long-session-name-zz");
      const { container } = render(<SessionCard s={long} current={false} now={null} />);
      await act();
      const nameEl = container.querySelector('span[title="use-code-cli-fixture-long-session-name-zz"]')!;
      expect(nameEl.textContent).toBe(middleTruncate("use-code-cli-fixture-long-session-name-zz", CARD_NAME_MAX));
      expect(nameEl.textContent!.endsWith("name-zz")).toBe(true);
      expect(container.querySelector("a")?.getAttribute("aria-label")).toContain("use-code-cli-fixture-long-session-name-zz");
    },
    "P2 sheet cards use the tighter budget, dialog cards the wider one": async () => {
      const long = sess("use-code-cli-fixture-long-session-name-zz");
      const nameOf = () => document.querySelector('[data-session-card] span[title="use-code-cli-fixture-long-session-name-zz"]')?.textContent;
      const { unmount } = render(
        <SessionSwitcher open onClose={() => {}} list={[sess("peter"), long]} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      expect(nameOf()).toBe(middleTruncate(long.name!, CARD_NAME_MAX_SHEET));
      unmount();
      media["(min-width: 1024px)"] = true;
      render(
        <SessionSwitcher open onClose={() => {}} list={[sess("peter"), long]} cur={cur} state="ready" now={null} cwd={CWD} />,
      );
      await act();
      expect(nameOf()).toBe(middleTruncate(long.name!, CARD_NAME_MAX));
    },
    "P2 mobile h1 keeps the suffix; full name in title and for screen readers": async () => {
      const initial = { success: true, data: { name: "use-code-cli-0f", entries: [], online: true, status: "idle" } };
      const { container } = render(<SessionView name="use-code-cli-0f" initial={initial as any} />);
      await act();
      const h1 = container.querySelector("h1")!;
      expect(h1.getAttribute("title")).toBe("use-code-cli-0f");
      const short = h1.querySelector("[data-h1-short]")!;
      expect(short.getAttribute("aria-hidden")).toBe("true");
      expect(short.className).toContain("sm:hidden");
      expect(short.textContent).toBe(middleTruncate("use-code-cli-0f", H1_MOBILE_MAX));
      expect(short.textContent!.length).toBeLessThanOrEqual(H1_MOBILE_MAX);
      expect(short.textContent!.endsWith("-0f")).toBe(true);
      expect(h1.querySelector(".sr-only")?.textContent).toBe("use-code-cli-0f");
    },
  }, fresh));

  it("P3 waiting cards render the reason on its own element; others do not", async () => {
    const waiting = sess("w", { status: "waiting", waitingFor: "AskUserQuestion" });
    const { container } = render(
      <div>
        <SessionCard s={waiting} current={false} now={null} />
        <SessionCard s={sess("idle-one")} current={false} now={null} />
      </div>,
    );
    await act();
    const reasons = container.querySelectorAll("[data-waiting-reason]");
    expect(reasons).toHaveLength(1);
    // Unknown reason: generic wording, with Claude Code's own words kept.
    expect(reasons[0]!.textContent).toBe("Waiting for you · AskUserQuestion");
    expect(reasons[0]!.className).toContain("line-clamp-2");
    expect(reasons[0]!.getAttribute("title")).toContain("Needs you:");
  });
});

describe("switcher Stop button", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  const stopCalls: { url: string; body: any }[] = [];
  let stopReply: { ok: boolean; body: any } = { ok: true, body: { success: true } };
  const stopRoutes = () => {
    stopCalls.length = 0;
    stopReply = { ok: true, body: { success: true } };
    dom.setFetch((async (url: string, init?: RequestInit) => {
      stopCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      return { ok: stopReply.ok, json: async () => stopReply.body } as any;
    }) as unknown as typeof fetch);
  };
  beforeEach(stopRoutes);
  const renderOpen = (list: ProjectSession[] = PROJECT) =>
    render(<SessionSwitcher open onClose={() => {}} list={list} cur={cur} state="ready" now={null} cwd={CWD} />);
  const stopFor = (name: string) =>
    document.querySelector(`button[aria-label="Stop session ${name}"]`) as HTMLButtonElement | null;
  const cardIds = () =>
    Array.from(document.querySelectorAll("[data-session-card]")).map((c) => c.getAttribute("data-session-card"));
  // S5: Stop asks first; these are the confirm dialog's parts.
  const confirmDialog = () => document.querySelector('[role="dialog"][aria-labelledby="confirm-dialog-title"]') as HTMLElement | null;
  const confirmButton = (label: "Stop session" | "Cancel") =>
    Array.from(confirmDialog()?.querySelectorAll("button") ?? []).find((b) => b.textContent === label) as HTMLButtonElement;
  /** Stop, then confirm: the one path that sends the stop. */
  const stopAndConfirm = async (name: string, ms = 20) => {
    await act(() => stopFor(name)!.click(), 10);
    await act(() => confirmButton("Stop session").click(), ms);
  };

  it("S5: Stop opens a confirm naming the session and sends NOTHING; focus starts on Cancel", async () => {
    renderOpen();
    await act(undefined, 10);
    await focusInDialog();
    await act(() => stopFor("james-tunnel")!.click(), 10);
    expect(stopCalls).toEqual([]);
    expect(confirmDialog()).not.toBeNull();
    expect(document.getElementById("confirm-dialog-title")!.textContent).toBe("Stop session james-tunnel?");
    expect(confirmDialog()!.textContent).toContain("Its Claude process ends. If it has any messages, you can resume it later.");
    await focusOn(() => confirmButton("Cancel"));
    // The confirm is outside the switcher dialog (never pinned to its box) and after it in the DOM.
    expect(dialog()!.contains(confirmDialog())).toBe(false);
    expect(dialog()!.compareDocumentPosition(confirmDialog()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("S5: Cancel or Escape closes the confirm only, stops nothing and returns focus", () => inTurn({
    "S5: Cancel stops nothing, keeps the card and returns focus to its Stop button": async () => {
      renderOpen();
      await act(undefined, 10);
      await focusInDialog();
      await act(() => stopFor("james-tunnel")!.click(), 10);
      await focusOn(() => confirmButton("Cancel"));
      await act(() => confirmButton("Cancel").click(), 20);
      expect(stopCalls).toEqual([]);
      expect(confirmDialog()).toBeNull();
      expect(cardIds()).toContain("id-james-tunnel");
      await focusOn(() => stopFor("james-tunnel"));
    },
    "S5: Escape closes the confirm only, not the switcher, and stops nothing": async () => {
      let closed = 0;
      render(<SessionSwitcher open onClose={() => { closed++; }} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />);
      await act(undefined, 10);
      await focusInDialog();
      await act(() => stopFor("james-tunnel")!.click(), 10);
      await focusOn(() => confirmButton("Cancel"));
      await key(document.activeElement!, { key: "Escape" });
      expect(stopCalls).toEqual([]);
      expect(confirmDialog()).toBeNull();
      expect(closed).toBe(0);
      expect(dialog()).not.toBeNull();
      // A second Escape (no confirm open) is the switcher's again.
      await key(document.activeElement!, { key: "Escape" });
      expect(closed).toBe(1);
    },
  }, async () => { await fresh(); stopRoutes(); }));

  it("S5 (StrictMode): confirming sends exactly ONE stop", async () => {
    render(<React.StrictMode><SessionSwitcher open onClose={() => {}} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} /></React.StrictMode>);
    await act(undefined, 10);
    await stopAndConfirm("james-tunnel");
    expect(stopCalls).toEqual([{ url: "/my/api/session/stop", body: { name: "id-james-tunnel", confirmed: true } }]);
  });

  // The stop route goes by the process first: this page's own would end the session being viewed.
  it("Stop on another card names that session and never sends this page's process", async () => {
    render(<SessionSwitcher open onClose={() => {}} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} currentProcess={() => "42@then"} />);
    await act(undefined, 10);
    await stopAndConfirm("james-tunnel");
    expect(stopCalls.map((c) => c.body)).toEqual([{ name: "id-james-tunnel", confirmed: true }]);
  });

  it("Stop is on every live card, the current one included", () => inTurn({
    "renders Stop on every live card, the current one included": async () => {
      renderOpen();
      await act(undefined, 10);
      for (const s of PROJECT) expect(stopFor(s.name!)).not.toBeNull();
      expect(document.querySelectorAll("[data-card-stop]")).toHaveLength(PROJECT.length);
    },
    "omits Stop for an offline or stopped session": async () => {
      renderOpen([sess("peter"), sess("gone", { status: "offline" }), sess("done", { status: "stopped" }), sess("live")]);
      await act(undefined, 10);
      expect(stopFor("gone")).toBeNull();
      expect(stopFor("done")).toBeNull();
      expect(stopFor("live")).not.toBeNull();
    },
  }, async () => { await fresh(); stopRoutes(); }));

  it("is valid HTML: Stop is a sibling after the card link, not nested in it", async () => {
    renderOpen();
    await act(undefined, 10);
    const btn = stopFor("james-tunnel")!;
    expect(btn.closest("a")).toBeNull();
    expect(document.querySelector("a button, a a")).toBeNull();
    // T33: Stop sits in the card's bottom actions row, both inside the card wrap.
    const link = btn.closest("[data-card-wrap]")!.querySelector("[data-session-card]")!;
    expect(link.getAttribute("data-session-card")).toBe("id-james-tunnel");
    // Tab order: the card link, then its Stop button.
    expect(link.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(btn.getAttribute("type")).toBe("button");
  });

  it("a stop posts the id and removes the card; a refused one keeps it", () => inTurn({
    "POSTs the session id to the stop endpoint and removes the card on success": async () => {
      renderOpen();
      await act(undefined, 10);
      expect(cardIds()).toContain("id-james-tunnel");
      await stopAndConfirm("james-tunnel");
      expect(stopCalls).toEqual([{ url: "/my/api/session/stop", body: { name: "id-james-tunnel", confirmed: true } }]);
      expect(cardIds()).not.toContain("id-james-tunnel");
      expect(cardIds()).toHaveLength(PROJECT.length - 1);
      // The counts follow the visible list.
      const all = Array.from(document.querySelectorAll('[role="tab"]')).find((t) => t.textContent?.startsWith("All"))!;
      expect(all.textContent).toContain(String(PROJECT.length - 1));
      // Focus stays inside the modal after the focused button unmounts.
      await focusInDialog();
    },
    "keeps the card when the stop fails (409 offline)": async () => {
      stopReply = { ok: false, body: { success: false, error: "session is offline; cannot stop it" } };
      renderOpen();
      await act(undefined, 10);
      await stopAndConfirm("james-tunnel");
      expect(stopCalls).toHaveLength(1);
      expect(cardIds()).toContain("id-james-tunnel");
      expect(stopFor("james-tunnel")!.disabled).toBe(false);
    },
  }, async () => { await fresh(); stopRoutes(); }));

  it("shows Stopping… disabled + aria-busy while the request is in flight", async () => {
    let release!: () => void;
    dom.setFetch((async () => {
      await new Promise<void>((r) => (release = r));
      return { ok: true, json: async () => ({ success: true }) } as any;
    }) as unknown as typeof fetch);
    renderOpen();
    await act(undefined, 10);
    await stopAndConfirm("james-tunnel", 10);
    const btn = stopFor("james-tunnel")!;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(btn.textContent).toBe("Stopping…");
    await act(() => release(), 20);
    expect(stopFor("james-tunnel")).toBeNull();
  });

  it("clicking Stop does not navigate: the click is cancelled and never reaches a link", async () => {
    let navigated = false;
    navigate.to = () => {
      navigated = true;
    };
    renderOpen();
    await act(undefined, 10);
    const before = window.location.href;
    const linkClicks: Event[] = [];
    document.addEventListener("click", (e) => {
      if ((e.target as Element).closest?.("a")) linkClicks.push(e);
    });
    const win = (document.defaultView ?? (globalThis as any).window) as any;
    const event = new win.MouseEvent("click", { bubbles: true, cancelable: true });
    await act(() => {
      stopFor("james-tunnel")!.dispatchEvent(event);
    }, 20);
    expect(event.defaultPrevented).toBe(true);
    expect(linkClicks).toHaveLength(0);
    expect(navigated).toBe(false);
    expect(window.location.href).toBe(before);
  });

  it("Alt+→ from a focused Stop button moves to the next card", async () => {
    renderOpen();
    await act(undefined, 10);
    await focusInDialog();
    const ids = cardIds();
    const i = ids.indexOf("id-james-tunnel");
    stopFor("james-tunnel")!.focus();
    await key(document.activeElement!, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    // The ring is the visible effect (Chrome cannot focus the href-less card).
    const selected = document.querySelector("[data-session-card][data-card-selected]");
    expect(selected?.getAttribute("data-session-card")).toBe(ids[i + 1]!);
  });

  it("Esc still closes the overlay with focus on a Stop button", async () => {
    let closed = 0;
    render(
      <SessionSwitcher open onClose={() => closed++} list={PROJECT} cur={cur} state="ready" now={null} cwd={CWD} />,
    );
    await act(undefined, 10);
    await focusInDialog();
    stopFor("james-tunnel")!.focus();
    await key(document.activeElement!, { key: "Escape", code: "Escape" });
    expect(closed).toBe(1);
  });
});

describe("PO card style", () => {
  const STRIPE = "shadow-[inset_0_3px_0_0_var(--color-accent-po)]";
  const po = (extra: Partial<ProjectSession> = {}) => sess("my-po", { hero: "SARAH", ...extra });
  const cardOf = (c: HTMLElement) => c.querySelector("[data-session-card]") as HTMLAnchorElement;
  const classes = (el: Element) => el.className.split(/\s+/).filter(Boolean);
  const renderCard = async (s: ProjectSession, props: { current?: boolean; selected?: boolean; po?: boolean } = {}) => {
    const { container } = render(
      <SessionCard s={s} current={!!props.current} now={null} selected={!!props.selected} po={!!props.po} onStop={() => {}} />,
    );
    await act();
    return container as HTMLElement;
  };

  it("the card's look per state: current over waiting over PO", () => inTurn({
    "look matrix: exact border + fill per state (current > waiting > PO)": () => {
      expect(cardLook({ current: false, waiting: false, po: true })).toBe("border border-accent-po/40 bg-po-soft hover:bg-po-soft/70");
      expect(cardLook({ current: false, waiting: true, po: true })).toBe("border border-orange bg-po-soft hover:bg-po-soft/70");
      expect(cardLook({ current: true, waiting: false, po: true })).toBe("border-2 border-accent-collaboration bg-teal-soft");
      expect(cardLook({ current: true, waiting: true, po: true })).toBe("border-2 border-accent-collaboration bg-teal-soft");
      // Non-PO states unchanged from before.
      expect(cardLook({ current: false, waiting: false, po: false })).toBe("border border-border bg-surface hover:bg-border/20");
      expect(cardLook({ current: false, waiting: true, po: false })).toBe("border border-orange bg-surface hover:bg-border/20");
      expect(cardLook({ current: true, waiting: false, po: false })).toBe("border-2 border-accent-collaboration bg-teal-soft");
    },
    ...Object.fromEntries(STATES.map(([label, s, current, look]) => [
      `${label}: rendered card has its look, the stripe, and the chip`, async () => {
        const c = await renderCard(s, { current, po: true });
        const a = cardOf(c);
        expect(a.className.endsWith(STRIPE + " " + look)).toBe(true);
        expect(classes(a)).toContain(STRIPE);
        expect(c.querySelector("[data-po-chip]")).not.toBeNull();
        // PO owns the avatar in every state, current included.
        const avatar = a.querySelector("[data-status-dot]")!.parentElement!;
        expect(classes(avatar)).toContain("bg-accent-po");
        expect(classes(avatar)).not.toContain("bg-accent-collaboration");
      }
    ])),
    "non-PO card: unchanged look, no stripe, no chip": async () => {
      const c = await renderCard(sess("dev", { hero: "JAMES" }));
      const a = cardOf(c);
      expect(a.className.endsWith("border border-border bg-surface hover:bg-border/20")).toBe(true);
      expect(classes(a)).not.toContain(STRIPE);
      expect(a.className).not.toContain("shadow-[");
      expect(c.querySelector("[data-po-chip]")).toBeNull();
    },
  }, fresh));

  const STATES: [string, ProjectSession, boolean, string][] = [
    ["PO only", po(), false, "border border-accent-po/40 bg-po-soft hover:bg-po-soft/70"],
    ["PO + waiting", po({ status: "waiting", waitingFor: "permission" }), false, "border border-orange bg-po-soft hover:bg-po-soft/70"],
    ["PO + current", po(), true, "border-2 border-accent-collaboration bg-teal-soft"],
    ["PO + current + waiting", po({ status: "waiting", waitingFor: "permission" }), true, "border-2 border-accent-collaboration bg-teal-soft"],
  ];

  it("the PO mark: a chip hidden from AT, said once in the label, beside the time", () => inTurn({
    "chip: PO cards only, aria-hidden, titled 'Product Owner', with the spec classes": async () => {
      const c = await renderCard(po(), { po: true });
      const chip = c.querySelector("[data-po-chip]")!;
      expect(chip.textContent).toBe("PO");
      expect(chip.getAttribute("aria-hidden")).toBe("true");
      expect(chip.getAttribute("title")).toBe("Product Owner");
      for (const t of ["shrink-0", "rounded-sm", "bg-accent-po", "text-surface", "uppercase", "text-[10px]", "leading-none"])
        expect(classes(chip)).toContain(t);
    },
    "aria-label announces 'Product Owner' once (chip hidden from AT)": async () => {
      const c = await renderCard(po({ status: "busy" }), { current: true, po: true });
      expect(cardOf(c).getAttribute("aria-label")).toBe("my-po — SARAH (Product Owner), ⏳ busy, current session");
    },
    "header row order: avatar, chip, time (chip before the ml-auto span)": async () => {
      const c = await renderCard(po(), { po: true });
      const header = cardOf(c).firstElementChild!;
      const kids = Array.from(header.children);
      expect(kids).toHaveLength(3);
      expect(kids[1]!.hasAttribute("data-po-chip")).toBe(true);
      expect(classes(kids[2]!)).toContain("ml-auto");
      // The avatar comes first and is not the chip or the time.
      expect(kids[0]!.hasAttribute("data-po-chip")).toBe(false);
      expect(classes(kids[0]!)).not.toContain("ml-auto");
      // Single-line row: flex without wrap.
      expect(classes(header)).toContain("flex");
      expect(classes(header)).not.toContain("flex-wrap");
    },
    "keyboard-selected PO card carries the ring AND the stripe": async () => {
      const c = await renderCard(po(), { selected: true, po: true });
      const cls = classes(cardOf(c));
      expect(cls).toContain("ring-2");
      expect(cls).toContain("ring-accent-collaboration");
      expect(cls).toContain(STRIPE);
    },
  }, fresh));

  const renderSwitcher = async (list: ProjectSession[], projectPo?: string | null) => {
    render(
      <SessionSwitcher open onClose={() => {}} list={list} cur={{ sessionId: "id-peter", name: "peter" }} state="ready" now={null} cwd={CWD} projectPo={projectPo} />,
    );
    await act();
  };
  const chipOwners = () =>
    Array.from(document.querySelectorAll("[data-po-chip]")).map((c) => c.closest("[data-session-card]")!.getAttribute("data-session-card"));

  it("only the running session the project names is marked, whatever its hero", () => inTurn({
    "in the switcher, only the configured PO card gets the chip; Stop stays on its tint": async () => {
      await renderSwitcher(PROJECT, "po-use-code-cli");
      expect(chipOwners()).toEqual(["id-po-use-code-cli"]);
      const card = document.querySelector("[data-session-card=\"id-po-use-code-cli\"]")!;
      expect(card.parentElement!.querySelector("[data-card-stop]")!.className).toContain("bg-surface");
    },
    "two SARAH sessions: only the one the project names is marked": async () => {
      const two = [sess("po-use-code-cli", { hero: "SARAH" }), sess("use-code-cli-10", { hero: "SARAH" })];
      await renderSwitcher(two, "use-code-cli-10");
      expect(chipOwners()).toEqual(["id-use-code-cli-10"]);
    },
    "configured PO not running: no card is marked, even SARAH ones": async () => {
      const two = [sess("po-use-code-cli", { hero: "SARAH" }), sess("use-code-cli-10", { hero: "SARAH" })];
      await renderSwitcher(two, "po-not-running");
      expect(chipOwners()).toEqual([]);
    },
    "no SARAH session and no configured PO: no chip at all": async () => {
      await renderSwitcher([sess("dev", { hero: "JAMES" }), sess("peter", { hero: "PETER" })], "po-not-running");
      expect(chipOwners()).toEqual([]);
    },
  }, fresh));

});

describe("PO style on strip chips", () => {
  const STRIPE = "shadow-[inset_0_3px_0_0_var(--color-accent-po)]";
  const classes = (el: Element) => el.className.split(/\s+/).filter(Boolean);
  const LIST = [
    sess("dev", { hero: "JAMES" }),
    sess("dev-wait", { hero: "PETER", status: "waiting", waitingFor: "permission" }),
    sess("po-use-code-cli", { hero: "SARAH" }),
    sess("po-wait", { hero: "sarah", status: "waiting", waitingFor: "permission" }),
  ];
  // The project PO is LIST's `po-use-code-cli` unless a case says otherwise;
  // `po-wait` is the second SARAH session that never gets the marker.
  const renderStrip = async (curName: string, list = LIST, projectPo: string | null = "po-use-code-cli") => {
    render(
      <SwitcherStrip list={list} cur={{ sessionId: `id-${curName}`, name: curName }} state="ready" now={null} expanded={false} onOpen={() => {}} projectPo={projectPo} />,
    );
    await act();
  };
  const poTags = () => Array.from(document.querySelectorAll("[data-po-tag]")).map((tag) => tag.closest("[data-session-chip]")!.getAttribute("data-session-chip"));
  const chip = (name: string) => document.querySelector(`[data-session-chip="id-${name}"]`) as HTMLAnchorElement;

  it("the chip's look per state: current over waiting over PO, never the stripe", () => inTurn({
    "chipLook matrix: exact border + fill per state (current > waiting > PO)": () => {
      expect(chipLook({ current: false, waiting: false, po: true })).toBe("border border-accent-po/40 bg-po-soft text-text-primary hover:bg-po-soft/70");
      expect(chipLook({ current: false, waiting: true, po: true })).toBe("border border-orange bg-po-soft text-text-primary hover:bg-po-soft/70");
      expect(chipLook({ current: true, waiting: false, po: true })).toBe("border-2 border-accent-collaboration bg-teal-soft font-semibold text-text-primary");
      expect(chipLook({ current: true, waiting: true, po: true })).toBe("border-2 border-accent-collaboration bg-teal-soft font-semibold text-text-primary");
      // Non-PO looks are exactly what the strip rendered before.
      expect(chipLook({ current: false, waiting: false, po: false })).toBe("border border-border bg-surface text-text-primary hover:bg-border/30");
      expect(chipLook({ current: false, waiting: true, po: false })).toBe("border border-orange bg-surface text-text-primary hover:bg-border/30");
      expect(chipLook({ current: true, waiting: false, po: false })).toBe("border-2 border-accent-collaboration bg-teal-soft font-semibold text-text-primary");
    },
    "PO chip (not current) gets the po-soft fill and weak violet border, never the stripe": async () => {
      await renderStrip("dev");
      const c = classes(chip("po-use-code-cli"));
      for (const t of ["bg-po-soft", "hover:bg-po-soft/70", "border-accent-po/40"]) expect(c).toContain(t);
      expect(c).not.toContain(STRIPE);
      expect(chip("po-use-code-cli").className).not.toContain("shadow-[");
      expect(c).not.toContain("bg-surface");
      expect(c).not.toContain("hover:bg-border/30");
      // The second SARAH session is not the project PO: no PO tint, but waiting
      // still keeps the orange border and the "!" badge.
      const w = chip("po-wait");
      expect(classes(w)).toContain("border-orange");
      expect(classes(w)).not.toContain("bg-po-soft");
      expect(classes(w)).not.toContain(STRIPE);
      expect(Array.from(w.querySelectorAll("span")).some((sp) => sp.textContent === "!" && classes(sp).includes("bg-orange"))).toBe(true);
    },
    "non-PO chips are unchanged: no stripe, no tint": async () => {
      await renderStrip("po-use-code-cli");
      for (const name of ["dev", "dev-wait"]) {
        const c = classes(chip(name));
        expect(c).not.toContain(STRIPE);
        expect(c).not.toContain("bg-po-soft");
        expect(c).toContain("bg-surface");
        expect(chip(name).className).not.toContain("shadow-[");
      }
    },
    "PO + current: full current treatment, no stripe, violet avatar": async () => {
      await renderStrip("po-use-code-cli");
      const a = chip("po-use-code-cli");
      expect(a.getAttribute("aria-current")).toBe("page");
      expect(a.className.endsWith(" border-2 border-accent-collaboration bg-teal-soft font-semibold text-text-primary")).toBe(true);
      for (const t of [STRIPE, "bg-po-soft", "hover:bg-po-soft/70", "bg-surface", "border-orange", "border-border", "border-accent-po/40"]) expect(classes(a)).not.toContain(t);
      const avatar = a.querySelector("[data-status-dot]")!.parentElement!;
      expect(classes(avatar)).toContain("bg-accent-po");
      expect(classes(a.querySelector("[data-status-dot]")!)).toContain("ring-teal-soft");
    },
  }, fresh));

  it("the PO tag: on the PO pill only, hidden from AT, said in its label, and not clipped", () => inTurn({
    "PO tag: on the PO pill (current included), aria-hidden, absent elsewhere": async () => {
      await renderStrip("po-use-code-cli");
      const tag = chip("po-use-code-cli").querySelector("[data-po-tag]")!;
      expect(tag).not.toBeNull();
      expect(tag.textContent).toBe("PO");
      expect(tag.getAttribute("aria-hidden")).toBe("true");
      for (const t of ["absolute", "-top-1.5", "left-6", "bg-accent-po", "text-surface", "ring-2", "ring-surface"]) expect(classes(tag)).toContain(t);
      for (const name of ["dev", "dev-wait", "po-wait"]) expect(chip(name).querySelector("[data-po-tag]")).toBeNull();
    },
    "strip list has top room (pt-1.5) so the PO tag and the '!' are not clipped": async () => {
      await renderStrip("dev");
      const ul = document.querySelector("[data-switcher-strip] ul")!;
      expect(classes(ul)).toContain("pt-1.5");
      expect(classes(ul)).toContain("pb-0.5");
      expect(classes(ul)).not.toContain("py-0.5");
    },
    "aria-label says 'Product Owner' for the PO chip only": async () => {
      await renderStrip("dev");
      expect(chip("po-use-code-cli").getAttribute("aria-label")).toContain("SARAH (Product Owner)");
      expect(chip("po-wait").getAttribute("aria-label")).not.toContain("Product Owner");
      expect(chip("dev").getAttribute("aria-label")).not.toContain("Product Owner");
    },
    "no inline PO badge on pills (only the absolute tag); the name keeps its full middleTruncate budget": async () => {
      const longPo = sess("po-use-code-cli-fixture-long-zz", { hero: "SARAH" });
      await renderStrip("dev", [sess("dev"), longPo], longPo.name!);
      const a = chip("po-use-code-cli-fixture-long-zz");
      expect(a.querySelector("[data-po-chip]")).toBeNull();
      // The only "PO" text is the out-of-flow tag.
      expect(classes(a.querySelector("[data-po-tag]")!)).toContain("absolute");
      expect(a.textContent!.replace("PO", "")).not.toContain("PO");
      expect(a.textContent).toContain(middleTruncate(longPo.name!));
    },
  }, fresh));

  it("only the configured PO is tagged, whatever the heroes or the order", () => inTurn({
    "one PO per project: the configured name decides, two SARAH chips never both get it": async () => {
      await renderStrip("dev");
      expect(poTags()).toEqual(["id-po-use-code-cli"]);
    },
    "the configured PO wins over list order (the later SARAH is marked)": async () => {
      await renderStrip("dev", LIST, "po-wait");
      expect(poTags()).toEqual(["id-po-wait"]);
    },
    "configured PO not running: no PO tag, even on SARAH chips": async () => {
      await renderStrip("dev", LIST, "po-not-running");
      expect(poTags()).toEqual([]);
    },
    "no SARAH session and no configured PO: no PO tag": async () => {
      await renderStrip("dev", [sess("dev", { hero: "JAMES" }), sess("peter", { hero: "PETER" })], "po-not-running");
      expect(poTags()).toEqual([]);
    },
  }, fresh));

});

describe("strip placeholder: no layout jump while peers load", () => {
  const cls = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const placeholder = (c: ParentNode) => c.querySelector("[data-switcher-placeholder]") as HTMLElement | null;
  const realStrip = (c: ParentNode) => c.querySelector("[data-switcher-strip]") as HTMLElement | null;
  /** The classes that decide the row's height, in DOM order: the row, its
   *  list padding, the tallest item height, and the count control height. */
  const heightSignature = (row: HTMLElement) => {
    const ul = row.querySelector("ul")!;
    const item = ul.firstElementChild!;
    const itemBox = item.matches("[data-session-chip], li") && item.querySelector("[data-session-chip]") ? item.querySelector("[data-session-chip]")! : item;
    const control = row.lastElementChild!;
    const pick = (el: Element, re: RegExp) => cls(el).filter((c) => re.test(c));
    return {
      row: pick(row, /^(flex|w-full|items-center|gap-1)$/),
      list: pick(ul, /^(py-|pt-|pb-|min-w-0|flex-1)/),
      item: pick(itemBox, /^h-/),
      control: pick(control, /^h-/),
    };
  };

  it("placeholderCount: at least one pill, at most six; unknown reserves a row", () => {
    expect(placeholderCount(1)).toBe(1);
    expect(placeholderCount(0)).toBe(1);
    expect(placeholderCount(2)).toBe(2);
    expect(placeholderCount(4)).toBe(4);
    expect(placeholderCount(40)).toBe(6);
    expect(placeholderCount(undefined)).toBe(3);
    expect(placeholderCount(null)).toBe(3);
  });

  it("rememberPeers/recallPeers: keeps same-project peers across switches and resets on foreign project or forget", () => {
    const cur = { sessionId: "id-peter", name: "peter" };
    rememberPeers(PROJECT);
    // The current entry stays (neighbor math needs it) but its stale status
    // is cleared; the current chip takes its status from the page meta.
    expect(recallPeers(cur)?.map((p) => p.sessionId)).toEqual(PROJECT.map((p) => p.sessionId));
    expect(recallPeers(cur)?.find((p) => p.sessionId === cur.sessionId)?.status).toBeUndefined();
    expect(recallPeers({ sessionId: "id-elsewhere", name: "elsewhere" })).toBeNull();
    forgetPeers();
    expect(recallPeers(cur)).toBeNull();
  });

  it("the placeholder has the strip's height, and the real strip replaces it in place", () => inTurn({
    "loading renders a same-height placeholder (never null), ready renders real chips in its place": async () => {
      const cur = { sessionId: "id-peter", name: "peter" };
      const { container, rerender } = render(
        <SwitcherStrip list={[]} cur={cur} state="loading" now={null} expanded={false} onOpen={() => {}} projectSize={4} />,
      ) as any;
      await act();
      const ph = placeholder(container)!;
      expect(ph).not.toBeNull();
      expect(realStrip(container)).toBeNull();
      // The pills are hidden from AT; the row is not, it holds the real button.
      expect(ph.querySelector("ul")!.getAttribute("aria-hidden")).toBe("true");
      expect(openButton(container).closest("[aria-hidden]")).toBeNull();
      expect(ph.querySelectorAll("li")).toHaveLength(4);
      expect(ph.className).not.toMatch(/animate-/);
      for (const li of Array.from(ph.querySelectorAll("li"))) expect(cls(li)).toContain("bg-border/30");
      const before = heightSignature(ph);

      rerender(<SwitcherStrip list={PROJECT} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} projectSize={4} />);
      await act();
      expect(placeholder(container)).toBeNull();
      const after = heightSignature(realStrip(container)!);
      expect(after).toEqual(before);
      expect(before).toEqual({ row: ["flex", "w-full", "items-center", "gap-1"], list: ["min-w-0", "flex-1", "pt-1.5", "pb-0.5"], item: ["h-11"], control: ["h-11"] });
    },
    "first load: placeholder, then the stream's peers replace it in place": async () => {
      const initial = { ...bootInitial, data: { ...bootInitial.data, projectSize: 5 } };
      const { container } = render(<SessionView name="peter" initial={initial as any} />);
      await act();
      const bottom = container.querySelector('[aria-label="Session controls"]')!;
      // First row of the bottom region, inside the centered width wrapper.
      const row = () => bottom.firstElementChild!.firstElementChild!;
      expect(row().hasAttribute("data-switcher-placeholder")).toBe(true);
      await act(() => { sessionStream()?.push({ success: true, data: { peers: PROJECT } }); }, 20);
      // Same slot (first row of the bottom region), now the real strip.
      expect(row().hasAttribute("data-switcher-strip")).toBe(true);
      expect(placeholder(container)).toBeNull();
    },
  }, fresh));

  it("keeps the touch-typing hide on the placeholder", async () => {
    // A focused textarea on a coarse pointer hides the real strip; same for the placeholder.
    media["(pointer: coarse)"] = true;
    installMatchMedia();
    const { container } = render(
      <div>
        <textarea id="chat-input" />
        <SwitcherStrip list={[]} cur={{ sessionId: "id-peter" }} state="loading" now={null} expanded={false} onOpen={() => {}} projectSize={3} />
      </div>,
    );
    await act();
    await act(() => (container.querySelector("#chat-input") as HTMLTextAreaElement).focus(), 10);
    expect(cls(placeholder(container))).toContain("hidden");
  });

  it("SSR: the page HTML reserves the row with the placeholder; the client's first render is identical", async () => {
    const initial = { ...bootInitial, data: { ...bootInitial.data, projectSize: 5 } };
    const html = renderToStaticMarkup(<SessionView name="peter" initial={initial as any} />);
    expect(html).toContain("data-switcher-placeholder");
    expect((html.match(/<li class="h-11/g) ?? []).length).toBe(5);
    const { container } = render(<SessionView name="peter" initial={initial as any} />);
    // Before any effect/stream: same placeholder markup as the server.
    const ph = placeholder(container)!;
    expect(ph).not.toBeNull();
    expect(html).toContain(ph.outerHTML);
  });

  it("a session with no transcript, or no stream, settles instead of loading forever", () => inTurn({
    "a session with no transcript yet: the empty snapshot still brings the strip and a settled empty state": async () => {
      // The events route answers a transcript-less session with an empty
      // snapshot plus peers (it used to 204, leaving no strip and a stuck
      // "Loading session transcript..." line).
      const initial = { ...bootInitial, data: { ...bootInitial.data, entries: [], projectSize: 5 } };
      const { container } = render(<SessionView name="peter" initial={initial as any} />);
      await act();
      expect(placeholder(container)).not.toBeNull();
      expect(container.textContent).toContain("Loading session transcript...");
      await act(() => {
        sessionStream()?.push({ success: true, append: false, appended: [], data: { name: "peter", transcriptPath: null, entries: [], online: true, status: "idle", peers: PROJECT } });
      }, 20);
      expect(placeholder(container)).toBeNull();
      expect(strip(container)?.querySelectorAll("[data-session-chip]")).toHaveLength(PROJECT.length);
      expect(container.textContent).toContain("No messages yet.");
      expect(container.textContent).not.toContain("Loading session transcript...");
    },
    "a 204 (no stream) also settles the empty state instead of loading forever": async () => {
      dom.setFetch(mock(async (url: string) => {
        if (String(url).includes("/events")) return new Response(null, { status: 204 });
        return { json: async () => bootInitial } as any;
      }) as any);
      const initial = { ...bootInitial, data: { ...bootInitial.data, entries: [] } };
      const { container } = render(<SessionView name="peter" initial={initial as any} />);
      await act(() => {}, 20);
      expect(container.textContent).toContain("No messages yet.");
    },
  }, fresh));

  it("clicking a chip moves the current highlight", async () => {
    const { container } = await mountWith(PROJECT);
    // Guard first: a missing strip or chip must fail with a clear message, not
    // a TypeError on a null, and must not pass on a stale DOM.
    const s = strip(container);
    expect(s, "the switcher strip should be rendered").not.toBeNull();
    const target = s!.querySelector('[data-session-chip="id-arch-review"]') as HTMLAnchorElement | null;
    expect(target, "the arch-review chip should be in the strip").not.toBeNull();
    expect(target!.getAttribute("aria-current")).toBeNull();
    // No shell in the test: keep the click from navigating the test window.
    s!.addEventListener("click", (e) => e.preventDefault(), { capture: true });
    // No fixed ms window: the highlight is what we wait for. An explicit ms on
    // act is only a MINIMUM wait, so under load (another test file running) the
    // state update could land after the assertion.
    await clickAndWait(target, () => expect(target!.getAttribute("aria-current")).toBe("page"));
    expect(s!.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it("in-app switch within the project: the new page mounts with the chips (no placeholder, no reset)", async () => {
    const first = await mountWith(PROJECT);
    first.unmount();
    // The shell remounts the page with the target's props; no stream push yet.
    const next = { success: true, data: { name: "arch-review", sessionId: "id-arch-review", cwd: CWD, entries: [], online: true, status: "idle", projectSize: 5 } };
    const { container } = render(<SessionView name="arch-review" initial={next as any} />);
    expect(placeholder(container)).toBeNull();
    const s = strip(container)!;
    expect(s).not.toBeNull();
    const current = s.querySelector('[aria-current="page"]');
    expect(current?.getAttribute("data-session-chip")).toBe("id-arch-review");
    expect(s.querySelectorAll("[data-session-chip]")).toHaveLength(PROJECT.length);
    // The current chip never shows the previous page's status: it is seeded
    // from this page's meta (idle here), not from the recalled snapshot.
    expect(current?.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("idle");
  });

  it("the current chip takes its status from the page, not from a remembered or cached peer", () => inTurn({
    "a single SSE push flipping the badge to busy flips the current chip too": async () => {
      const { container } = await mountWith(PROJECT);
      const chip = () => strip(container)!.querySelector('[aria-current="page"]') as HTMLElement;
      expect(chip().querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("idle");

      // The peers list still says idle for the current session (server caches
      // it for SESSION_PEERS_TTL_MS); only the meta status flips.
      await act(() => {
        sessionStream()?.push({
          success: true,
          data: { status: "busy", online: true, peers: PROJECT.map((p) => ({ ...p, status: p.sessionId === "id-peter" ? "idle" : p.status })) },
        });
      }, 20);

      expect(chip().querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("busy");
      expect(chip().getAttribute("aria-label")).toContain("⏳ busy");
    },
    "switch path: remembered busy, new page boots idle -> the current chip renders idle": async () => {
      // Page 1: the stream reports peter as busy (this is what get remembered).
      const first = await mountWith(PROJECT.map((p) => (p.sessionId === "id-peter" ? { ...p, status: "busy" } : p)));
      first.unmount();
      expect(recallPeers({ sessionId: "id-peter", name: "peter" })?.find((p) => p.sessionId === "id-peter")?.status).toBeUndefined();

      // In-app switch to the same session: the new page's own meta says idle and
      // no stream push has arrived yet.
      const { container } = render(<SessionView name="peter" initial={bootInitial as any} />);
      const chip = strip(container)!.querySelector('[aria-current="page"]') as HTMLElement;
      expect(chip.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("idle");
      expect(chip.getAttribute("aria-label")).toContain("Idle");
    },
    "switch path: remembered idle, new page boots busy -> the current chip renders busy": async () => {
      const first = await mountWith(PROJECT);
      first.unmount();

      const busy = { success: true, data: { ...bootInitial.data, status: "busy" } };
      const { container } = render(<SessionView name="peter" initial={busy as any} />);
      const chip = strip(container)!.querySelector('[aria-current="page"]') as HTMLElement;
      expect(chip.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("busy");
      expect(chip.getAttribute("aria-label")).toContain("⏳ busy");
    },
  }, fresh));

  it("in-app switch to another project does not reuse the old chips", async () => {
    const first = await mountWith(PROJECT);
    first.unmount();
    const other = { success: true, data: { name: "elsewhere", sessionId: "id-elsewhere", cwd: "/repo/other", entries: [], online: true, status: "idle", projectSize: 2 } };
    const { container } = render(<SessionView name="elsewhere" initial={other as any} />);
    expect(strip(container)).toBeNull();
    expect(placeholder(container)).not.toBeNull();
  });
});

describe("switcher command row (Phase 15)", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  const LIST = [
    sess("peter", { lastPrompt: "build the switcher" }),
    sess("session-a", { hero: "JAMES" }),
    sess("session-b", { hero: "WANDA" }),
    sess("other-1545"),
  ];
  const calls: { url: string; body: any }[] = [];
  let reply: { ok: boolean; status?: number; body: any } = { ok: true, body: { success: true, message: "peter\n  state  idle · active", ms: 24 } };
  let hold: Promise<void> | null = null;
  const commandRoutes = () => {
    calls.length = 0;
    hold = null;
    reply = { ok: true, body: { success: true, message: "peter\n  state  idle · active", ms: 24 } };
    dom.setFetch((async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      if (hold) await hold;
      if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return { ok: reply.ok, status: reply.status ?? (reply.ok ? 200 : 500), json: async () => reply.body } as any;
    }) as unknown as typeof fetch);
  };
  beforeEach(commandRoutes);
  const renderOpen = (open = true) =>
    render(<SessionSwitcher open={open} onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />);
  const input = () => document.querySelector('input[type="search"]') as HTMLInputElement;
  const row = () => document.querySelector('[role="option"][data-command-row]') as HTMLElement | null;
  const runButton = () => document.querySelector("[data-command-run]") as HTMLButtonElement | null;
  const output = () => document.querySelector("[data-command-output]") as HTMLElement | null;
  const type = async (value: string) => {
    const el = input();
    const win = el.ownerDocument.defaultView as any;
    await act(() => {
      el.value = value;
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    }, 10);
  };
  const enter = () => {
    input().focus();
    return key(input(), { key: "Enter", code: "Enter" });
  };

  it("the command row shows for a matching command only", () => inTurn({
    "an empty filter shows no command row and today's footer": async () => {
      media["(min-width: 1024px)"] = true;
      renderOpen();
      await act(undefined, 10);
      expect(row()).toBeNull();
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(input().getAttribute("aria-expanded")).toBe("false");
      expect(input().hasAttribute("aria-activedescendant")).toBe(false);
      expect(document.querySelector("[data-switcher-footer]")!.textContent).toBe("Alt ⌥+←/→ select · Enter open · Tab move · Esc close");
    },
    "'1545' shows no command row, and Enter does nothing": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("1545");
      expect(row()).toBeNull();
      expect(document.querySelectorAll("[data-session-card]")).toHaveLength(1);
      await enter();
      await act(undefined, 10);
      expect(calls).toEqual([]);
    },
    "a matched command with no matching card shows only the row, no 'No sessions match'": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("pid");
      expect(row()).not.toBeNull();
      expect(document.querySelector("[data-session-card]")).toBeNull();
      expect(document.querySelector("[data-switcher-empty]")).toBeNull();
    },
  }, async () => { await fresh(); commandRoutes(); }));

  it("one row above the grid names the current session; the sheet drops the label", () => inTurn({
    "'ses' shows one highlighted row above the grid, naming the current session": async () => {
      media["(min-width: 1024px)"] = true;
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      const options = document.querySelectorAll('[role="option"]');
      expect(options).toHaveLength(1);
      const r = row()!;
      expect(r.getAttribute("aria-selected")).toBe("true");
      expect(r.getAttribute("aria-label")).toBe("use-code-cli session peter, Session info");
      expect(r.textContent).toContain("use-code-cli");
      expect(r.textContent).toContain("Session info");
      expect(r.textContent).toContain("Run ↵");
      expect(input().getAttribute("role")).toBe("combobox");
      expect(input().getAttribute("aria-expanded")).toBe("true");
      expect(input().getAttribute("aria-controls")).toBe("session-switcher-commands");
      expect(input().getAttribute("aria-activedescendant")).toBe(r.id);
      // Above the card grid.
      const grid = document.querySelector('ul[role="list"]')!;
      expect(r.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // Only the typed letters of "session" are underlined.
      expect(r.querySelector(".underline")!.textContent).toBe("ses");
      expect(document.querySelector("[data-switcher-footer]")!.textContent).toBe("Enter run · Alt ⌥+←/→ select · Esc close");
    },
    "drops the label and the word Run on the sheet": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      expect(row()!.textContent).not.toContain("Session info");
      expect(runButton()!.textContent).toBe("↵");
      expect(runButton()!.getAttribute("aria-label")).toBe("Run use-code-cli session peter");
      expect(document.querySelector("[data-switcher-footer]")).toBeNull();
    },
  }, async () => { await fresh(); commandRoutes(); }));

  it("Enter or a click runs it on the current session and shows the output", () => inTurn({
    "Enter POSTs only { id, target: current }, shows Running, then the output; the overlay stays open": async () => {
      media["(min-width: 1024px)"] = true;
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      await enter();
      await act(undefined, 10);
      expect(calls).toEqual([{ url: "/my/api/session/command", body: { id: "session-info", target: "peter" } }]);
      expect(runButton()!.disabled).toBe(true);
      expect(runButton()!.getAttribute("aria-busy")).toBe("true");
      expect(runButton()!.textContent).toContain("Running");
      // Enter while running does nothing.
      await enter();
      expect(calls).toHaveLength(1);
      await act(() => release(), 20);
      expect(output()!.getAttribute("data-command-output")).toBe("done");
      expect(output()!.getAttribute("aria-label")).toBe("Output of use-code-cli session");
      expect(output()!.querySelector("pre")!.textContent).toBe("peter\n  state  idle · active");
      expect(output()!.querySelector("pre")!.className.split(" ")).toContain("whitespace-pre");
      expect(output()!.textContent).toContain("✓ done · 24ms");
      expect(document.querySelector("[data-command-status]")!.textContent).toBe("Session info done");
      expect(dialog()).not.toBeNull();
      // Enter after a result runs it again.
      reply = { ok: true, body: { success: true, message: "second", ms: 1300 } };
      await enter();
      await act(undefined, 20);
      expect(calls).toHaveLength(2);
      expect(output()!.querySelector("pre")!.textContent).toBe("second");
      expect(output()!.textContent).toContain("1.3s");
    },
    "a click on the row runs it too": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("info");
      await act(() => row()!.click(), 20);
      expect(calls).toEqual([{ url: "/my/api/session/command", body: { id: "session-info", target: "peter" } }]);
      expect(output()).not.toBeNull();
    },
  }, async () => { await fresh(); commandRoutes(); }));

  it("a failure shows '✕ failed' and the error text, wrapped", async () => {
    reply = { ok: false, status: 404, body: { success: false, error: "session not found" } };
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    await enter();
    await act(undefined, 20);
    expect(output()!.getAttribute("data-command-output")).toBe("error");
    expect(output()!.textContent).toContain("✕ failed");
    const pre = output()!.querySelector("pre")!;
    expect(pre.textContent).toBe("session not found");
    expect(pre.className).toContain("whitespace-pre-wrap");
    expect(document.querySelector("[data-command-status]")!.textContent).toBe("Session info failed");
  });

  it("D7: Alt+→ rings another card but the target stays the current session", async () => {
    media["(min-width: 1024px)"] = true;
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    await key(input(), { code: "ArrowRight", key: "ArrowRight", altKey: true });
    const ringed = document.querySelector("[data-card-selected]")!;
    expect(ringed.getAttribute("data-session-card")).not.toBe("id-peter");
    expect(row()!.getAttribute("aria-label")).toBe("use-code-cli session peter, Session info");
    // Typing hands the selection back to the row (D9); the target never moved.
    await type("sess");
    expect(document.querySelector("[data-card-selected]")).toBeNull();
    await enter();
    await act(undefined, 20);
    expect(calls[0]!.body).toEqual({ id: "session-info", target: "peter" });
  });

  it("keeps the output while its command matches, drops it otherwise; ✕ clears it", async () => {
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    await enter();
    await act(undefined, 20);
    await type("session");
    expect(output()).not.toBeNull();
    await type("sessionx");
    expect(output()).toBeNull();
    await type("ses");
    expect(output()).toBeNull();
    await enter();
    await act(undefined, 20);
    await act(() => (document.querySelector("[data-command-clear]") as HTMLButtonElement).click(), 10);
    expect(output()).toBeNull();
    await focusOn(input);
  });

  it("Copy writes the output to the clipboard", async () => {
    const written: string[] = [];
    const nav = window.navigator as any;
    const had = Object.getOwnPropertyDescriptor(nav, "clipboard");
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (t: string) => { written.push(t); } } });
    try {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      await enter();
      await act(undefined, 20);
      await act(() => (document.querySelector("[data-command-copy]") as HTMLButtonElement).click(), 10);
      expect(written).toEqual(["peter\n  state  idle · active"]);
      expect((document.querySelector("[data-command-copy]") as HTMLElement).textContent).toBe("Copied");
    } finally {
      if (had) Object.defineProperty(nav, "clipboard", had);
      else delete nav.clipboard;
    }
  });

  it("closing while a run is in flight drops the late reply without throwing", async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const view = renderOpen();
    await act(undefined, 10);
    await type("ses");
    await enter();
    await act(undefined, 10);
    expect(calls).toHaveLength(1);
    await act(() => view.rerender(<SessionSwitcher open={false} onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />), 10);
    await act(() => release(), 20);
    await act(() => view.rerender(<SessionSwitcher open onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />), 20);
    expect(output()).toBeNull();
    expect(row()).toBeNull();
  });
});

describe("Open terminal on sessions that need you", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  const LIST = [
    sess("peter"),
    sess("asks", { status: "idle", asksUser: "Ship it now?", ptyJobId: "pty-1-7" }),
    sess("outside", { status: "waiting", waitingFor: "permission prompt", ptyJobId: null }),
    sess("prompt", { status: "waiting", waitingFor: "permission prompt", ptyJobId: "pty-1-42" }),
    sess("quiet", { status: "idle", ptyJobId: "pty-1-9" }),
  ];
  const renderOpen = () =>
    render(<SessionSwitcher open onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />);
  const wrapOf = (name: string) =>
    document.querySelector(`[data-session-card="id-${name}"]`)!.closest("[data-card-wrap]") as HTMLElement;
  const termIn = (root: ParentNode) => root.querySelector("[data-open-terminal]") as HTMLAnchorElement | null;

  it("a link only for needs-you + a pty job, on cards and chips; otherwise where to answer", () => inTurn({
    "shows the link only for needs-you + a pty job, pointing at its terminal": async () => {
      media["(min-width: 1024px)"] = true;
      renderOpen();
      await act(undefined, 10);
      expect(termIn(wrapOf("prompt"))!.getAttribute("href")).toBe("/my/terminal/pty-1-42");
      expect(termIn(wrapOf("asks"))!.getAttribute("href")).toBe("/my/terminal/pty-1-7");
      expect(termIn(wrapOf("outside"))).toBeNull();
      expect(termIn(wrapOf("quiet"))).toBeNull();
      expect(termIn(wrapOf("peter"))).toBeNull();
      // Valid HTML: a sibling of the card link, never nested in it.
      expect(document.querySelector("a a")).toBeNull();
    },
    "a needs-you card with no pty job explains where to answer": async () => {
      renderOpen();
      await act(undefined, 10);
      expect(document.querySelector('[data-session-card="id-outside"]')!.getAttribute("title")).toBe(
        "Started outside use-code-cli, answer in its own terminal",
      );
      expect(document.querySelector('[data-session-card="id-prompt"]')!.hasAttribute("title")).toBe(false);
    },
    "the strip puts the link beside a needs-you chip with a pty job only": async () => {
      render(<SwitcherStrip list={LIST} cur={cur} state="ready" now={null} expanded={false} onOpen={() => {}} />);
      await act(undefined, 10);
      const liOf = (name: string) =>
        document.querySelector(`[data-session-chip="id-${name}"]`)!.closest("li") as HTMLElement;
      const link = termIn(liOf("prompt"))!;
      expect(link.getAttribute("href")).toBe("/my/terminal/pty-1-42");
      expect(link.getAttribute("aria-label")).toBe("Open terminal of prompt");
      // The label is desktop-only (lg:inline); the icon always shows.
      expect(link.querySelector("span")!.className).toContain("hidden lg:inline");
      expect(termIn(liOf("asks"))).not.toBeNull();
      expect(termIn(liOf("outside"))).toBeNull();
      expect(termIn(liOf("quiet"))).toBeNull();
      expect(liOf("outside").querySelector("[data-session-chip]")!.getAttribute("title")).toContain(
        "Started outside use-code-cli, answer in its own terminal",
      );
      expect(document.querySelector("a a")).toBeNull();
    },
  }, fresh));

  it("is icon + label in the dialog and icon-only (named) on the sheet", async () => {
    media["(min-width: 1024px)"] = true;
    const view = renderOpen();
    await act(undefined, 10);
    let link = termIn(wrapOf("prompt"))!;
    expect(link.textContent).toBe("Open terminal");
    expect(link.getAttribute("aria-label")).toBe("Open terminal of prompt");
    view.unmount();

    media = {};
    installMatchMedia();
    renderOpen();
    await act(undefined, 10);
    link = termIn(wrapOf("prompt"))!;
    expect(link.textContent).toBe("");
    expect(link.querySelector("svg")).not.toBeNull();
    expect(link.getAttribute("aria-label")).toBe("Open terminal of prompt");
  });

});

describe("one selection: command row or a ringed card (D9)", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  // Every card matches "ses" too (name or prompt), as on the real page.
  const LIST = [
    sess("peter", { lastPrompt: "session work" }),
    sess("session-a", { hero: "JAMES" }),
    sess("session-b", { hero: "WANDA" }),
  ];
  const calls: string[] = [];
  const desktopRoutes = () => {
    calls.length = 0;
    dom.setFetch((async (url: string) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ success: true, message: "ok", ms: 1 }) } as any;
    }) as unknown as typeof fetch);
    media["(min-width: 1024px)"] = true;
  };
  beforeEach(desktopRoutes);
  let closed = 0;
  const renderOpen = () => {
    closed = 0;
    return render(<SessionSwitcher open onClose={() => { closed++; }} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />);
  };
  const input = () => document.querySelector('input[type="search"]') as HTMLInputElement;
  const row = () => document.querySelector("[data-command-row]") as HTMLElement | null;
  const ringed = () => document.querySelector("[data-card-selected]")?.getAttribute("data-session-card") ?? null;
  const type = async (value: string) => {
    const el = input();
    const win = el.ownerDocument.defaultView as any;
    await act(() => {
      el.value = value;
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    }, 10);
  };
  /** Alt+→ until a card other than the current one is ringed. */
  const ringOther = async (init: KeyboardEventInit = {}) => {
    for (let i = 0; i < LIST.length && (ringed() === null || ringed() === "id-peter"); i++) {
      await key(document.activeElement ?? input(), { code: "ArrowRight", key: "ArrowRight", altKey: true, ...init });
    }
    expect(ringed()).not.toBeNull();
    expect(ringed()).not.toBe("id-peter");
    return ringed()!;
  };
  // Chrome cannot focus the href-less card links, so focus stays in the filter.
  const pressEnter = (init: KeyboardEventInit = {}) => {
    input().focus();
    return key(input(), { key: "Enter", code: "Enter", ...init });
  };

  it("Enter opens the ringed card, also with Alt held or from the command row", () => inTurn({
    "(a) empty filter: Alt+→ then Enter opens the ringed card": async () => {
      renderOpen();
      await act(undefined, 10);
      input().focus();
      const id = await ringOther();
      const ev = await pressEnter();
      expect(ev.defaultPrevented).toBe(true);
      expect(appShellNavigations).toEqual([{ href: `/my/session/${encodeURIComponent(id)}`, options: { restoreToBottom: true } }]);
      expect(closed).toBe(1);
    },
    "(b) 'ses': Alt+→ moves the one selection to a card; Enter opens it and does not POST": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      expect(row()!.getAttribute("aria-selected")).toBe("true");
      expect(input().getAttribute("aria-activedescendant")).toBe(row()!.id);
      input().focus();
      const id = await ringOther();
      expect(row()!.getAttribute("aria-selected")).toBe("false");
      expect(input().hasAttribute("aria-activedescendant")).toBe(false);
      expect(row()!.className).not.toContain("bg-teal-soft");
      expect(document.querySelector("[data-switcher-footer]")!.textContent).toBe("Alt ⌥+←/→ select · Enter open · Tab move · Esc close");
      await pressEnter();
      await act(undefined, 20);
      expect(calls).toEqual([]);
      expect(appShellNavigations.map((n) => n.href)).toEqual([`/my/session/${encodeURIComponent(id)}`]);
    },
    "(d) Enter with Alt still held after Alt+→ opens the card": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      input().focus();
      const id = await ringOther();
      await pressEnter({ altKey: true });
      await act(undefined, 20);
      expect(calls).toEqual([]);
      expect(appShellNavigations.map((n) => n.href)).toEqual([`/my/session/${encodeURIComponent(id)}`]);
    },
  }, async () => { await fresh(); desktopRoutes(); }));

  it("(c) typing after (b) puts the selection back on the row and clears the ring; Enter runs the command", async () => {
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    input().focus();
    await ringOther();
    await type("sess");
    expect(ringed()).toBeNull();
    expect(row()!.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(row()!.id);
    await pressEnter();
    await act(undefined, 20);
    expect(calls).toEqual(["/my/api/session/command"]);
    expect(appShellNavigations).toEqual([]);
  });

  it("Enter on the ringed current session just closes (no-op switch)", async () => {
    renderOpen();
    await act(undefined, 10);
    input().focus();
    while (ringed() !== "id-peter") {
      await key(input(), { code: "ArrowRight", key: "ArrowRight", altKey: true });
    }
    await pressEnter();
    expect(appShellNavigations).toEqual([]);
    expect(closed).toBe(1);
  });

  it("Enter on another control keeps its own job while a card is ringed", async () => {
    renderOpen();
    await act(undefined, 10);
    input().focus();
    await ringOther();
    const tab = document.querySelector("#session-switcher-tab-needs") as HTMLButtonElement;
    tab.focus();
    const ev = await key(tab, { key: "Enter", code: "Enter" });
    expect(ev.defaultPrevented).toBe(false);
    expect(appShellNavigations).toEqual([]);
  });

  it("clicking the command row while a card is ringed runs it and takes the selection back", async () => {
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    input().focus();
    await ringOther();
    await act(() => row()!.click(), 20);
    expect(calls).toEqual(["/my/api/session/command"]);
    expect(ringed()).toBeNull();
    expect(row()!.getAttribute("aria-selected")).toBe("true");
  });
});

describe("T30: Alt+←/→ cycles command rows and cards", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  // Every card matches "ses" too (name or prompt), as on the real page.
  const LIST = [
    sess("peter", { lastPrompt: "session work" }),
    sess("session-a", { hero: "JAMES" }),
    sess("session-b", { hero: "WANDA" }),
  ];
  const calls: { url: string; body: any }[] = [];
  const desktopRoutes = () => {
    calls.length = 0;
    dom.setFetch((async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      return { ok: true, status: 200, json: async () => ({ success: true, message: "ok", ms: 1 }) } as any;
    }) as unknown as typeof fetch);
    media["(min-width: 1024px)"] = true;
  };
  beforeEach(desktopRoutes);
  const renderOpen = (extra: Record<string, unknown> = {}) =>
    render(<SessionSwitcher open onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} {...extra} />);
  const input = () => document.querySelector('input[type="search"]') as HTMLInputElement;
  const row = () => document.querySelector("[data-command-row]") as HTMLElement | null;
  const ringed = () => document.querySelector("[data-card-selected]")?.getAttribute("data-session-card") ?? null;
  const cardKeys = () => Array.from(document.querySelectorAll("[data-session-card]")).map((c) => c.getAttribute("data-session-card"));
  const rowSelected = () => row()?.getAttribute("aria-selected") === "true";
  const footer = () => document.querySelector("[data-switcher-footer]")!.textContent;
  const type = async (value: string) => {
    const el = input();
    const win = el.ownerDocument.defaultView as any;
    await act(() => {
      el.value = value;
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    }, 10);
  };
  const alt = (dir: "ArrowLeft" | "ArrowRight", from: EventTarget = document.activeElement ?? input()) =>
    key(from, { code: dir, key: dir, altKey: true });
  // Chrome cannot focus the href-less card links, so focus stays in the filter.
  const pressEnter = () => {
    input().focus();
    return key(input(), { key: "Enter", code: "Enter" });
  };
  /** Exactly one selection: the row or one ringed card, never both, never none. */
  const oneSelection = () => {
    const n = (rowSelected() ? 1 : 0) + document.querySelectorAll("[data-card-selected]").length;
    expect(n).toBe(1);
  };

  it("the cycle walks the row and every card, both ways; cards only without a row", () => inTurn({
    "(a) Alt+← from the row reaches the last card, Alt+→ wraps back to the row, and Enter runs it": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      input().focus();
      expect(rowSelected()).toBe(true);
      await alt("ArrowLeft");
      expect(ringed()).toBe(cardKeys().at(-1)!);
      expect(rowSelected()).toBe(false);
      oneSelection();
      await alt("ArrowRight");
      expect(ringed()).toBeNull();
      expect(rowSelected()).toBe(true);
      expect(input().getAttribute("aria-activedescendant")).toBe(row()!.id);
      expect(row()!.className).toContain("bg-teal-soft");
      expect(footer()).toBe("Enter run · Alt ⌥+←/→ select · Esc close");
      oneSelection();
      const ev = await pressEnter();
      await act(undefined, 20);
      expect(ev.defaultPrevented).toBe(true);
      // One POST (the filter's Enter and the overlay's never both run it), no card opened.
      expect(calls).toEqual([{ url: "/my/api/session/command", body: { id: "session-info", target: "peter" } }]);
      expect(appShellNavigations).toEqual([]);
      expect(document.querySelector("[data-command-output]")).not.toBeNull();
    },
    "(b) Alt+→ walks row → every card in order → row; Alt+← walks it backwards": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      input().focus();
      const keys = cardKeys();
      expect(keys).toHaveLength(3);
      const forward: (string | null)[] = [];
      for (let i = 0; i <= keys.length; i++) {
        await alt("ArrowRight");
        oneSelection();
        forward.push(rowSelected() ? "row" : ringed());
      }
      expect(forward).toEqual([...keys, "row"]);
      const backward: (string | null)[] = [];
      for (let i = 0; i <= keys.length; i++) {
        await alt("ArrowLeft");
        oneSelection();
        backward.push(rowSelected() ? "row" : ringed());
      }
      expect(backward).toEqual([...keys].reverse().concat("row"));
    },
    "(b) with no command row the cycle is cards only, as before": async () => {
      renderOpen();
      await act(undefined, 10);
      input().focus();
      expect(row()).toBeNull();
      await alt("ArrowRight");
      expect(ringed()).toBe(cardKeys()[0]!);
      await alt("ArrowLeft");
      expect(ringed()).toBe(cardKeys().at(-1)!);
    },
  }, async () => { await fresh(); desktopRoutes(); }));

  it("back on the row, by wrapping or typing, the command still targets the current session", () => inTurn({
    "(c) D7: after ringing other cards and wrapping to the row, the command still targets the current session": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      input().focus();
      await alt("ArrowLeft");
      expect(ringed()).not.toBe("id-peter");
      // While a card is ringed the row still names the current session.
      expect(row()!.getAttribute("aria-label")).toBe("use-code-cli session peter, Session info");
      await alt("ArrowRight");
      expect(rowSelected()).toBe(true);
      await pressEnter();
      await act(undefined, 20);
      expect(calls.map((c) => c.body)).toEqual([{ id: "session-info", target: "peter" }]);
    },
    "(d) D9: typing after reaching the row and ringing a card puts the selection back on the row": async () => {
      renderOpen();
      await act(undefined, 10);
      await type("ses");
      input().focus();
      await alt("ArrowLeft");
      await alt("ArrowRight");
      await alt("ArrowRight");
      expect(ringed()).toBe(cardKeys()[0]!);
      await type("sess");
      expect(ringed()).toBeNull();
      expect(rowSelected()).toBe(true);
      expect(input().getAttribute("aria-activedescendant")).toBe(row()!.id);
      await pressEnter();
      await act(undefined, 20);
      expect(calls.map((c) => c.body)).toEqual([{ id: "session-info", target: "peter" }]);
    },
  }, async () => { await fresh(); desktopRoutes(); }));

  it("Alt+→ from a card's Stop button steps relative to that card, not from the row", async () => {
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    expect(rowSelected()).toBe(true);
    const keys = cardKeys();
    const stop = Array.from(document.querySelectorAll<HTMLElement>("[data-card-stop]")).find((b) =>
      b.closest("[data-card-wrap]")!.querySelector("[data-session-card]")!.getAttribute("data-session-card") === keys[1],
    )!;
    expect(stop).toBeTruthy();
    stop.focus();
    await alt("ArrowRight", stop);
    expect(ringed()).toBe(keys[2]!);
    oneSelection();
  });

  it("a snapshot taken on the row restores the row as the one selection, and Enter runs it", async () => {
    const stateRef = { current: null as any };
    const first = renderOpen({ stateRef });
    await act(undefined, 10);
    await type("ses");
    input().focus();
    await alt("ArrowLeft");
    await alt("ArrowRight");
    const snap = stateRef.current;
    expect(snap.query).toBe("ses");
    expect(typeof snap.selectedKey).toBe("string");
    expect(cardKeys()).not.toContain(snap.selectedKey);
    await act(() => { first.unmount(); });
    renderOpen({ initialQuery: snap.query, initialSelectedKey: snap.selectedKey });
    await act(undefined, 10);
    expect(ringed()).toBeNull();
    expect(rowSelected()).toBe(true);
    await pressEnter();
    await act(undefined, 20);
    expect(calls.map((c) => c.body)).toEqual([{ id: "session-info", target: "peter" }]);
    expect(appShellNavigations).toEqual([]);
  });
});

describe("T32: the selected card is safe, visible and announced", () => {
  const cur = { sessionId: "id-peter", name: "peter" };
  const LIST = [
    sess("peter", { lastPrompt: "session work" }),
    sess("session-a", { hero: "JAMES" }),
    sess("session-b", { hero: "WANDA" }),
  ];
  const calls: { url: string; body: any }[] = [];
  const desktopRoutes = () => {
    calls.length = 0;
    dom.setFetch((async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      return { ok: true, status: 200, json: async () => ({ success: true, message: "ok", ms: 1 }) } as any;
    }) as unknown as typeof fetch);
    media["(min-width: 1024px)"] = true;
  };
  beforeEach(desktopRoutes);
  const renderOpen = () =>
    render(<SessionSwitcher open onClose={() => {}} list={LIST} cur={cur} state="ready" now={null} cwd={CWD} />);
  const input = () => document.querySelector('input[type="search"]') as HTMLInputElement;
  const row = () => document.querySelector("[data-command-row]") as HTMLElement | null;
  const card = (id: string) => document.querySelector(`[data-session-card="${id}"]`) as HTMLElement;
  const ringed = () => document.querySelector("[data-card-selected]")?.getAttribute("data-session-card") ?? null;
  const stopOf = (id: string) => card(id).closest("[data-card-wrap]")!.querySelector("[data-card-stop]") as HTMLButtonElement;
  const announce = () => document.querySelector("[data-card-announce]") as HTMLElement;
  const confirmDialog = () => document.querySelector('[role="dialog"][aria-labelledby="confirm-dialog-title"]');
  const type = async (value: string) => {
    const el = input();
    const win = el.ownerDocument.defaultView as any;
    await act(() => {
      el.value = value;
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    }, 10);
  };
  const alt = (dir: "ArrowLeft" | "ArrowRight") =>
    key(document.activeElement ?? document.body, { code: dir, key: dir, altKey: true });
  /** Enter on whatever has focus, plus the browser's native button activation when not prevented. */
  const enterOnActive = async () => {
    const el = document.activeElement as HTMLElement;
    const ev = await key(el, { key: "Enter", code: "Enter" });
    if (!ev.defaultPrevented && el.tagName === "BUTTON") await act(() => el.click(), 10);
    await act(undefined, 20);
    return ev;
  };
  const inFilter = () => focusOn(input);

  it("T32: Enter on Stop stops only when no card was selected since", () => inTurn({
    "T32: Alt+→ from a Stop button rings the next card, focus moves to the filter, and Enter opens that card (not Stop)": async () => {
      renderOpen();
      await act(undefined, 10);
      const stop = stopOf("id-session-a");
      await act(() => stop.focus());
      expect(document.activeElement).toBe(stop);
      await alt("ArrowRight");
      // Still stepped from the Stop button's card (T30), then focus left the Stop button.
      expect(ringed()).toBe("id-session-b");
      await inFilter();
      await enterOnActive();
      expect(confirmDialog()).toBeNull();
      expect(appShellNavigations.map((n) => n.href)).toEqual(["/my/session/id-session-b"]);
    },
    "T32: Enter on a focused Stop button with no Alt step since still opens the confirmation": async () => {
      renderOpen();
      await act(undefined, 10);
      // Even with a card ringed earlier, Tab-ing to a Stop button gives Enter back to Stop.
      input().focus();
      await alt("ArrowRight");
      expect(ringed()).toBe("id-peter");
      const stop = stopOf("id-session-b");
      await act(() => stop.focus());
      const ev = await enterOnActive();
      expect(ev.defaultPrevented).toBe(false);
      expect(confirmDialog()).not.toBeNull();
      expect(appShellNavigations).toEqual([]);
    },
  }, async () => { await fresh(); desktopRoutes(); }));

  it("T32: every step, onto a card or the command row, leaves focus in the filter; Enter on the row runs it", async () => {
    renderOpen();
    await act(undefined, 10);
    await type("ses");
    await act(() => stopOf("id-session-a").focus());
    await alt("ArrowLeft");
    expect(ringed()).toBe("id-peter");
    await inFilter();
    await alt("ArrowLeft");
    expect(ringed()).toBeNull();
    expect(row()!.getAttribute("aria-selected")).toBe("true");
    await inFilter();
    await enterOnActive();
    expect(confirmDialog()).toBeNull();
    expect(calls.map((c) => c.body)).toEqual([{ id: "session-info", target: "peter" }]);
    expect(appShellNavigations).toEqual([]);
  });

  it("T32: a selected card wears an offset ring, so a selected Current card differs from an unselected one", async () => {
    renderOpen();
    await act(undefined, 10);
    const current = () => card("id-peter").className;
    const ringClasses = ["ring-2", "ring-accent-collaboration", "ring-offset-2", "ring-offset-surface"];
    for (const c of ringClasses) expect(current().split(/\s+/)).not.toContain(c);
    const unselected = current();
    input().focus();
    await alt("ArrowRight");
    expect(ringed()).toBe("id-peter");
    for (const c of ringClasses) expect(current().split(/\s+/)).toContain(c);
    expect(current()).not.toBe(unselected);
    // Another card gets the same selected look.
    await alt("ArrowRight");
    for (const c of ringClasses) expect(card("id-session-a").className.split(/\s+/)).toContain(c);
    for (const c of ringClasses) expect(current().split(/\s+/)).not.toContain(c);
  });

  it("T32: an Alt step onto a card is announced politely (name, plus current); never on open, typing or the row", async () => {
    renderOpen();
    await act(undefined, 10);
    expect(announce().getAttribute("aria-live")).toBe("polite");
    expect(announce().textContent).toBe("");
    await type("ses");
    expect(announce().textContent).toBe("");
    input().focus();
    await alt("ArrowRight");
    expect(ringed()).toBe("id-peter");
    expect(announce().textContent).toBe("peter, current");
    await alt("ArrowRight");
    expect(announce().textContent).toBe("session-a");
    // Cards stay out of the command listbox; activedescendant never names a card.
    expect(card("id-session-a").closest('[role="listbox"]')).toBeNull();
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    // Typing hands the selection back to the row (D9) and says nothing.
    await type("sess");
    expect(announce().textContent).toBe("");
    // Onto the row: the combobox's activedescendant speaks for it, not this region.
    await alt("ArrowLeft");
    await alt("ArrowRight");
    expect(row()!.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(row()!.id);
    expect(announce().textContent).toBe("");
  });
});

describe("No reply needed", () => {
  const LIST = [
    sess("peter"),
    sess("asks", { status: "idle", asksUser: "Ship it now?" }),
    sess("prompt", { status: "waiting", waitingFor: "permission prompt" }),
  ];
  const calls: { url: string; body: any }[] = [];
  let ok = true;
  const renderOpen = async () => {
    calls.length = 0;
    dom.setFetch((async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      return { ok, status: ok ? 200 : 409, json: async () => ({ success: ok, error: ok ? undefined : "asked again" }) } as any;
    }) as unknown as typeof fetch);
    render(<SessionSwitcher open onClose={() => {}} list={LIST} cur={{ sessionId: "id-peter", name: "peter" }} state="ready" now={null} cwd={CWD} />);
    await act(undefined, 10);
  };
  const wrapOf = (name: string) => document.querySelector(`[data-session-card="id-${name}"]`)!.closest("[data-card-wrap]")!;
  const buttonIn = (name: string) => wrapOf(name).querySelector<HTMLButtonElement>("[data-no-reply-needed]");

  it("is on a question only, never on a real wait or a quiet session", async () => {
    await renderOpen();
    expect(buttonIn("asks")!.textContent).toBe("No reply needed");
    expect(buttonIn("asks")!.closest("a")).toBeNull();
    expect(buttonIn("prompt")).toBeNull();
    expect(buttonIn("peter")).toBeNull();
  });

  it("clears the card at once and hands the focus to Stop", async () => {
    ok = true;
    await renderOpen();
    await act(() => buttonIn("asks")!.click(), 20);
    expect(calls).toEqual([{ url: "/my/api/session/un-needs-you", body: { name: "id-asks", question: "Ship it now?" } }]);
    expect(buttonIn("asks")).toBeNull();
    expect(wrapOf("asks").querySelector("[data-waiting-reason]")).toBeNull();
    expect(wrapOf("prompt").querySelector("[data-waiting-reason]")).not.toBeNull();
    expect(document.activeElement).toBe(wrapOf("asks").querySelector("[data-card-stop]"));
  });

  it("a failure keeps the card flagged and says so", async () => {
    ok = false;
    await renderOpen();
    await act(() => buttonIn("asks")!.click(), 20);
    ok = true;
    expect(buttonIn("asks")!.textContent).toBe("Not saved, retry");
    expect(wrapOf("asks").querySelector('[role="alert"]')!.textContent).toContain("asked again");
    expect(wrapOf("asks").querySelector("[data-waiting-reason]")).not.toBeNull();
  });

  it("a failure on one question is not shown on the session's next question", async () => {
    const switcher = (asksUser: string) => (
      <SessionSwitcher open onClose={() => {}} list={[sess("asks", { asksUser })]} cur={{ sessionId: "id-peter", name: "peter" }} state="ready" now={null} cwd={CWD} />
    );
    dom.setFetch((async () => Response.json({ success: false, error: "asked again" }, { status: 409 })) as unknown as typeof fetch);
    const { rerender } = render(switcher("Ship it now?"));
    await act(undefined, 10);
    await act(() => buttonIn("asks")!.click(), 20);
    expect(buttonIn("asks")!.textContent).toBe("Not saved, retry");
    await act(() => rerender(switcher("Delete the old table?")), 10);
    expect(buttonIn("asks")!.textContent).toBe("No reply needed");
    expect(wrapOf("asks").querySelector('[role="alert"]')).toBeNull();
  });

  it("in the Needs you tab, the focus moves only when the user has not moved it", async () => {
    for (const movedOn of [false, true]) {
      let answer!: () => void;
      await renderOpen();
      dom.setFetch((() => new Promise((resolve) => { answer = () => resolve(Response.json({ success: true })); })) as unknown as typeof fetch);
      const tab = document.querySelector<HTMLButtonElement>("#session-switcher-tab-needs")!;
      await act(() => tab.click(), 10);
      await act(() => buttonIn("asks")!.click(), 10);
      const other = wrapOf("prompt").querySelector<HTMLButtonElement>("[data-card-stop]")!;
      if (movedOn) await act(() => other.focus());
      await act(() => answer(), 20);
      expect(document.querySelector('[data-session-card="id-asks"]')).toBeNull();
      expect(document.activeElement).toBe(movedOn ? other : tab);
      cleanIt({ withoutJsdom: true });
    }
  });
});

describe("T33: card buttons never overlap; the selected ring is never clipped", () => {
  const LIST = [
    sess("peter"),
    sess("asks", { status: "idle", asksUser: "Ship it now?", ptyJobId: "pty-1-7" }),
    sess("quiet", { status: "idle" }),
  ];
  const renderOpen = (list: ProjectSession[] = LIST) =>
    render(<SessionSwitcher open onClose={() => {}} list={list} cur={{ sessionId: "id-peter", name: "peter" }} state="ready" now={null} cwd={CWD} />);
  const wrapOf = (name: string) =>
    document.querySelector(`[data-session-card="id-${name}"]`)!.closest("[data-card-wrap]") as HTMLElement;
  const tokens = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);
  const scroller = () =>
    Array.from(document.querySelectorAll<HTMLElement>("#session-switcher div")).find((d) => tokens(d).includes("overflow-y-auto"))!;

  it("T33: Open terminal and Stop share one row without overlapping, on every width", () => inTurn({
    "T33: both buttons share one bottom row: Open terminal left, Stop right, a gap between, Tab order kept": async () => {
      media["(min-width: 1024px)"] = true;
      renderOpen();
      await act(undefined, 10);
      const wrap = wrapOf("asks");
      const row = wrap.querySelector("[data-card-actions]")!;
      const stop = row.querySelector("[data-card-stop]")!;
      const term = row.querySelector("[data-open-terminal]")!;
      expect(stop).not.toBeNull();
      expect(term).not.toBeNull();
      // One flex row inside the card's reserved bottom padding: never two absolutes.
      for (const t of ["absolute", "inset-x-3", "bottom-3", "flex", "items-end", "gap-2", "pointer-events-none"]) expect(tokens(row)).toContain(t);
      for (const t of ["absolute", "right-3", "left-3"]) {
        expect(tokens(stop)).not.toContain(t);
        expect(tokens(term)).not.toContain(t);
      }
      // The buttons take clicks; a press between them falls through to the card link.
      for (const t of ["pointer-events-auto", "ml-auto", "shrink-0", "whitespace-nowrap"]) expect(tokens(stop)).toContain(t);
      for (const t of ["pointer-events-auto", "order-first", "shrink-0"]) expect(tokens(term)).toContain(t);
      // DOM (Tab) order unchanged: card link, Stop, Open terminal.
      const link = wrap.querySelector("[data-session-card]")!;
      expect(link.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(stop.compareDocumentPosition(term) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // Names, title and focus ring kept.
      expect(stop.getAttribute("aria-label")).toBe("Stop session asks");
      expect(term.getAttribute("aria-label")).toBe("Open terminal of asks");
      expect(term.getAttribute("title")).toBe("Open terminal of asks");
      for (const el of [stop, term]) expect(tokens(el)).toContain("focus-visible:ring-2");
    },
    "T33: beside Stop, the dialog's 'Open terminal' label shows only on a card wide enough (else the icon)": async () => {
      media["(min-width: 1024px)"] = true;
      renderOpen();
      await act(undefined, 10);
      const wrap = wrapOf("asks");
      expect(tokens(wrap)).toContain("@container/card");
      const label = wrap.querySelector("[data-open-terminal] span")!;
      expect(label.textContent).toBe("Open terminal");
      expect(tokens(label)).toEqual(["hidden", "@min-[288px]/card:inline"]);
      expect(wrap.querySelector("[data-open-terminal] svg")).not.toBeNull();
    },
    "T33: a card with only one button looks as before": async () => {
      media["(min-width: 1024px)"] = true;
      // No name and no id: nothing to stop it by, so Open terminal only.
      renderOpen([...LIST, sess("", { sessionId: undefined, asksUser: "Ship it now?", ptyJobId: "pty-1-8" })]);
      await act(undefined, 10);
      const only = document.querySelector('[data-open-terminal][href$="pty-1-8"]')!.closest("[data-card-wrap]")!;
      expect(only.querySelector("[data-card-stop]")).toBeNull();
      const label = only.querySelector("[data-open-terminal] span")!;
      expect(label.textContent).toBe("Open terminal");
      expect(label.hasAttribute("class")).toBe(false);
      // Stop alone stays at the right edge.
      const stopOnly = wrapOf("quiet");
      expect(stopOnly.querySelector("[data-open-terminal]")).toBeNull();
      expect(tokens(stopOnly.querySelector("[data-card-stop]"))).toContain("ml-auto");
    },
    "T33: on the sheet Open terminal stays icon-only beside Stop": async () => {
      media["(min-width: 1024px)"] = false;
      renderOpen();
      await act(undefined, 10);
      const term = wrapOf("asks").querySelector("[data-open-terminal]")!;
      expect(term.querySelector("span")).toBeNull();
      expect(tokens(term)).toContain("w-11");
      expect(term.getAttribute("aria-label")).toBe("Open terminal of asks");
    },
  }, fresh));

  it("T33: the scroller leaves room for the selected ring, and scrolling keeps it in view", () => inTurn({
    ...Object.fromEntries([true, false].map((desktop) => [
      `T33: ${desktop ? "dialog" : "sheet"}: the scroller leaves room for the selected ring + offset, and scrolling keeps it in view`, async () => {
        media["(min-width: 1024px)"] = desktop;
        renderOpen();
        await act(undefined, 10);
        // ring-2 + ring-offset-2 draw 4px outside the card: every scroller edge has >= 4px.
        const pad = tokens(scroller());
        expect(pad).toContain("px-4");
        expect(pad).toContain(desktop ? "pt-2" : "pt-1");
        expect(pad).toContain(desktop ? "pb-4" : "pb-6");
        // scrollIntoView (Alt+←/→) stops 8px short of the edge, ring included.
        for (const c of document.querySelectorAll("[data-session-card]")) expect(tokens(c)).toContain("scroll-m-2");
      }
    ])),
  }, fresh));
});

describe("current card header keeps 'Current' on one line", () => {
  const html = (s: ProjectSession, current: boolean) =>
    renderToStaticMarkup(<SessionCard s={s} current={current} now={null} po />);
  const cls = (markup: string, attr: string) => {
    const m = markup.match(new RegExp(`<[^>]*${attr}[^>]*class="([^"]*)"|<[^>]*class="([^"]*)"[^>]*${attr}`));
    return (m?.[1] ?? m?.[2] ?? "").split(" ");
  };

  it("'Current' never wraps: the chips give way first, on the current card only", () => inTurn({
    "never shrinks or wraps the label, and the header is the size container": () => {
      const m = html(sess("po-use-code-cli", { launchedBy: "pty" }), true);
      expect(cls(m, "data-card-when")).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap", "ml-auto"]));
      expect(cls(m, "data-card-when")).not.toContain("truncate");
      expect(cls(m, "data-card-head")).toContain("@container");
    },
    "on the current card the ⌨ chip gives way first, then the PO chip": () => {
      const m = html(sess("po-use-code-cli", { launchedBy: "pty" }), true);
      expect(cls(m, "data-launched-by")).toEqual(expect.arrayContaining(["hidden", "@min-[164px]:block"]));
      expect(cls(m, "data-po-chip")).toEqual(expect.arrayContaining(["hidden", "@min-[138px]:block"]));
    },
    "other cards keep their chips and let the time truncate, as before": () => {
      const m = html(sess("james", { launchedBy: "pty" }), false);
      expect(cls(m, "data-launched-by")).not.toContain("hidden");
      expect(cls(m, "data-po-chip")).not.toContain("hidden");
      expect(cls(m, "data-card-when")).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    },
  }));

});

describe("the way back to the switcher (Phase 20, D11)", () => {
  // A fake sessionStorage per case, never the real one; restored by descriptor.
  const g = globalThis as any;
  let savedStorage: PropertyDescriptor | undefined;
  let rp: typeof import("../../../../../lib/web/return-point");
  const HERE = "/my/session/id-peter";
  const STORE = "ucc:return:v1";
  const wayBack = async () => {
    rp = await import("../../../../../lib/web/return-point");
    savedStorage = Object.getOwnPropertyDescriptor(g, "sessionStorage");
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
    rp.resetReturnPointForTests();
    dom.setURL("http://localhost" + HERE);
  };
  beforeEach(wayBack);
  const wayBackDone = () => {
    if (savedStorage) Object.defineProperty(g, "sessionStorage", savedStorage);
    else delete g.sessionStorage;
    rp.resetReturnPointForTests();
  };
  afterEach(wayBackDone);

  const stored = () => JSON.parse(g.sessionStorage.getItem(STORE) ?? "{}");
  const searchBox = () => dialog()!.querySelector('input[type="search"], input[role="combobox"], input') as HTMLInputElement;
  const typeFilter = async (value: string) => {
    const input = searchBox();
    const win = document.defaultView as any;
    await act(() => {
      input.focus();
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    }, 10);
  };
  const ringed = () => dialog()?.querySelector("[data-session-card][data-card-selected]")?.getAttribute("data-session-card") ?? null;

  /** Open the switcher, filter, ring the first card, then leave as the shell would. */
  async function leaveWithSwitcher(filter: string) {
    const utils = await mountWith(PROJECT);
    await act(() => openButton(utils.container).click(), 10);
    expect(dialog()).not.toBeNull();
    await typeFilter(filter);
    await key(document, { key: "ArrowRight", code: "ArrowRight", altKey: true });
    const key0 = ringed();
    expect(key0).not.toBeNull();
    rp.recordNavigation(HERE, "/my/terminal/pty-1-5");
    cleanIt({ withoutJsdom: true });
    return key0!;
  }

  it("the session page renders the Sessions crumb and its h1, without the old back link", async () => {
    const { container } = await mountWith(PROJECT);
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]')!;
    expect(nav.querySelector('ol > li a[href="/my/sessions"]')?.textContent).toContain("Sessions");
    const h1 = nav.querySelector('h1[aria-current="page"]')!;
    expect(h1.getAttribute("title")).toBe("peter");
    expect(container.querySelectorAll("h1").length).toBe(1);
    expect(container.textContent).not.toContain("Back to sessions");
  });

  it("leaving with the switcher open snapshots its filter and ring, under the session's name", async () => {
    const ring = await leaveWithSwitcher("e");
    const s = stored();
    expect(s.snapshots[HERE].ui.switcher).toEqual({ open: true, query: "e", selectedKey: ring, tab: "all" });
    // A human label, never a raw path.
    expect(s.records["/my/terminal/pty-1-5"]).toMatchObject({ from: HERE, label: "peter" });
  });

  it("a back move reopens it with the same filter and ring; the transcript still lands at the bottom", async () => {
    const ring = await leaveWithSwitcher("e");
    const win = (globalThis as any).window;
    const scrolls: number[] = [];
    const originalScrollTo = win.scrollTo;
    win.scrollTo = (arg: any, y?: number) => scrolls.push(arg && typeof arg === "object" ? arg.top : y);
    try {
      Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 4321 });
      rp.markReturn(HERE);
      await mountWith(PROJECT);
      // The bottom landing is a deferred 300ms timer.
      await act(() => {}, 350);
      expect(dialog()).not.toBeNull();
      expect(searchBox().value).toBe("e");
      expect(ringed()).toBe(ring);
      // D9: the ring is the one selection, so no command row is active.
      expect(searchBox().getAttribute("aria-activedescendant")).toBeNull();
      // Landed at the bottom (the old transcript spot is never restored).
      expect(scrolls.length).toBeGreaterThan(0);
      expect(scrolls.every((top) => top > 0)).toBe(true);
      // The mark is consumed: closing and opening again starts fresh.
      await key(document, { key: "Escape" });
      expect(dialog()).toBeNull();
      await act(() => openButton(document.body).click(), 10);
      expect(searchBox().value).toBe("");
      expect(ringed()).toBeNull();
    } finally {
      win.scrollTo = originalScrollTo;
    }
  });

  it("nothing reopens on a fresh visit, an expired snapshot, or when it was closed", () => inTurn({
    "a fresh visit never reopens it, even with a snapshot on file": async () => {
      await leaveWithSwitcher("e");
      await mountWith(PROJECT);
      await act(() => {}, 30);
      expect(dialog()).toBeNull();
    },
    "an expired snapshot does not reopen it": async () => {
      await leaveWithSwitcher("e");
      const s = stored();
      s.snapshots[HERE].at = Date.now() - rp.RETURN_TTL_MS - 1;
      g.sessionStorage.setItem(STORE, JSON.stringify(s));
      rp.markReturn(HERE);
      await mountWith(PROJECT);
      await act(() => {}, 30);
      expect(dialog()).toBeNull();
    },
    "leaving with the switcher closed restores nothing": async () => {
      await mountWith(PROJECT);
      rp.recordNavigation(HERE, "/my/terminal/pty-1-5");
      cleanIt({ withoutJsdom: true });
      expect(stored().snapshots[HERE].ui).toBeUndefined();
      rp.markReturn(HERE);
      await mountWith(PROJECT);
      await act(() => {}, 30);
      expect(dialog()).toBeNull();
    },
  }, async () => { wayBackDone(); await fresh(); await wayBack(); }));

  it("'Open terminal' rings the card it was clicked on, so the way back lands on it", async () => {
    const list = PROJECT.map((s) => (s.name === "po-use-code-cli" ? { ...s, ptyJobId: "pty-1-5" } : s));
    const { container } = await mountWith(list);
    await act(() => openButton(container).click(), 10);
    await key(document, { key: "ArrowRight", code: "ArrowRight", altKey: true });
    expect(ringed()).not.toBe("id-po-use-code-cli");
    const link = dialog()!.querySelector("[data-open-terminal]") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/my/terminal/pty-1-5");
    // Read the snapshot at the moment the shell would (document click, bubble).
    let atLeave: unknown;
    const onDoc = (e: Event) => {
      rp.recordNavigation(HERE, "/my/terminal/pty-1-5");
      atLeave = stored().snapshots[HERE].ui.switcher.selectedKey;
      e.preventDefault();
    };
    document.addEventListener("click", onDoc);
    await act(() => link.click(), 10);
    document.removeEventListener("click", onDoc);
    expect(atLeave).toBe("id-po-use-code-cli");
  });
});
