import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, render } from "reshow-unit";
import SessionView, { H1_MOBILE_MAX } from "../SessionView.client";
import SwitcherStrip, { shouldFade } from "../SwitcherStrip.client";
import SessionSwitcher, { CARD_NAME_MAX, CARD_NAME_MAX_SHEET, SessionCard } from "../SessionSwitcher.client";
import { navigate } from "../SwitcherNav.client";
import { middleTruncate, type ProjectSession } from "../project-sessions";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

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
let originalFetch: typeof fetch;
let originalMatchMedia: unknown;
let originalNavigate: (href: string) => void;
let media: Record<string, boolean> = {};

const bootInitial = {
  success: true,
  data: { name: "peter", sessionId: "id-peter", cwd: CWD, entries: [], online: true, status: "idle", hero: "PETER" },
};

function installMatchMedia() {
  const win = (globalThis as any).window ?? globalThis;
  win.matchMedia = (query: string) => ({
    matches: !!media[query],
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  const win = (globalThis as any).window ?? globalThis;
  originalMatchMedia = win.matchMedia;
  originalNavigate = navigate.to;
  media = {};
  installMatchMedia();
  sse.reset();
  globalThis.fetch = sse.fetchMock(async () => ({ json: async () => bootInitial }) as any);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  const win = (globalThis as any).window ?? globalThis;
  win.matchMedia = originalMatchMedia;
  navigate.to = originalNavigate;
  document.body.style.overflow = "";
});

/** The stream serving /my/api/sessions/events (latest connection). */
function sessionsStream() {
  const events = sse.fetchCalls.filter((c) => c.url.includes("/events"));
  let idx = -1;
  events.forEach((c, i) => {
    if (c.url.includes("/my/api/sessions/events")) idx = i;
  });
  return sse.streams[idx];
}

/** The page's own stream (/my/api/session/events?peers=1) now carries the
 *  strip's peers, so the strip is fed from it rather than a second stream. */
function sessionStream() {
  const events = sse.fetchCalls.filter((c) => c.url.includes("/events"));
  for (let i = events.length - 1; i >= 0; i--) {
    if (/\/my\/api\/session\/events/.test(events[i].url)) {
      const idx = sse.fetchCalls.indexOf(events[i]);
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

async function key(target: EventTarget, init: KeyboardEventInit) {
  const win = (document.defaultView ?? (globalThis as any).window) as any;
  const event = new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(() => {
    target.dispatchEvent(event);
  }, 10);
  return event;
}

const strip = (c: HTMLElement) =>
  c.querySelector('nav[aria-label="Switch session in this project"]') as HTMLElement | null;
const dialog = () => document.querySelector('[role="dialog"]#session-switcher') as HTMLElement | null;
const openButton = (c: HTMLElement) => c.querySelector("[data-switcher-open]") as HTMLButtonElement;

describe("session switcher — SessionView integration", () => {
  it("never opens a second sessions stream: the strip rides the session stream", async () => {
    render(<SessionView name="x" initial={{ success: true, data: { name: "x", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    cleanup();
    await mountWith([sess("peter"), sess("arch-review")]);
    // The only /events call is the page's own session stream, asking for peers.
    const events = sse.fetchCalls.filter((c) => c.url.includes("/events"));
    expect(events.some((c) => c.url.includes("/my/api/sessions/events"))).toBe(false);
    const own = events.find((c) => c.url.includes("/my/api/session/events"));
    expect(own?.url).toContain("peers=1");
    expect(own?.init?.method).toBe("POST");
  });

  it("does not render the strip or header nav for a single session", async () => {
    const { container } = await mountWith([sess("peter"), OTHER_PROJECT]);
    expect(strip(container)).toBeNull();
    expect(container.querySelector("[data-switcher-nav]")).toBeNull();
  });

  it("renders the strip for two same-project sessions, as the first row of the bottom region", async () => {
    const { container } = await mountWith([sess("peter"), sess("arch-review"), OTHER_PROJECT]);
    const nav = strip(container);
    expect(nav).not.toBeNull();
    const region = container.querySelector('[role="region"][aria-label="Session controls"]');
    expect(region?.firstElementChild).toBe(nav);
    // Other projects never leak into the strip.
    expect(nav?.textContent).not.toContain("elsewhere");
    expect(nav?.querySelectorAll("li")).toHaveLength(2);
  });

  it("marks exactly one chip as the current page, in stable name order", async () => {
    const { container } = await mountWith([...PROJECT].reverse());
    const nav = strip(container)!;
    const current = nav.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]?.getAttribute("aria-label")).toContain("current session");
    expect(current[0]?.textContent).toContain("peter");
    const names = Array.from(nav.querySelectorAll("li a")).map((a) => a.getAttribute("title"));
    expect(names).toEqual(["arch-review", "james-tunnel", "peter", "po-use-code-cli", "shell-71"]);
  });

  it("links chips to /my/session/<encoded sessionId>", async () => {
    const { container } = await mountWith([sess("peter"), sess("a b", { sessionId: "id/with space" })]);
    const hrefs = Array.from(strip(container)!.querySelectorAll("li a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/my/session/id%2Fwith%20space");
    expect(hrefs).toContain("/my/session/id-peter");
  });

  it("says 'Needs you' in words for a waiting session (not colour only)", async () => {
    const { container } = await mountWith(PROJECT);
    const chip = strip(container)!.querySelector('[data-session-chip="id-po-use-code-cli"]')!;
    expect(chip.getAttribute("aria-label")).toContain("Needs you: Waiting for approval in the terminal");
    expect(chip.className).toContain("border-orange");
    expect(openButton(container).getAttribute("aria-label")).toBe("All 5 sessions in this project, 1 needs you");
  });

  it("shows `i / N` and prev/next targets in the header", async () => {
    const { container } = await mountWith(PROJECT);
    expect(container.querySelector("[data-switcher-position]")?.textContent).toBe("3 / 5");
    const prev = container.querySelector('a[aria-label^="Previous session"]');
    const next = container.querySelector('a[aria-label^="Next session"]');
    expect(prev?.getAttribute("aria-label")).toBe("Previous session: james-tunnel");
    expect(next?.getAttribute("href")).toBe("/my/session/id-po-use-code-cli");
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
    expect(document.getElementById(labelId)?.textContent).toBe("Switch session");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
    // Mobile: focus lands on the selected tab, not search (PO Q5).
    expect(document.activeElement?.getAttribute("role")).toBe("tab");

    await key(document, { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe("");
  });

  it("returns focus to the opener after a pointer open that left <body> focused (Esc + backdrop)", async () => {
    const { container } = await mountWith(PROJECT);
    const trigger = openButton(container);
    for (const close of ["esc", "backdrop"] as const) {
      (document.activeElement as HTMLElement | null)?.blur?.();
      expect(document.activeElement).toBe(document.body);
      // Safari: a pointer click does not focus the button.
      await act(() => trigger.click(), 10);
      expect(document.activeElement).not.toBe(trigger);
      expect(dialog()).not.toBeNull();
      if (close === "esc") {
        await key(document, { key: "Escape" });
      } else {
        const win = document.defaultView as any;
        const backdrop = document.querySelector("[data-switcher-backdrop]")!;
        await act(() => backdrop.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true })), 10);
      }
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it("returns focus to the header Switch button when it was the (unfocused) opener", async () => {
    const { container } = await mountWith(PROJECT);
    const sw = container.querySelector("[data-switcher-switch]") as HTMLButtonElement;
    (document.activeElement as HTMLElement | null)?.blur?.();
    await act(() => sw.click(), 10);
    await key(document, { key: "Escape" });
    expect(document.activeElement).toBe(sw);
  });

  it("falls back to a visible trigger after Alt+K from <body>", async () => {
    const { container } = await mountWith(PROJECT);
    (document.activeElement as HTMLElement | null)?.blur?.();
    await key(document.body, { code: "KeyK", key: "˚", altKey: true });
    expect(dialog()).not.toBeNull();
    await key(document, { key: "Escape" });
    const triggers = [openButton(container), container.querySelector("[data-switcher-switch]")];
    expect(triggers).toContain(document.activeElement as any);
  });

  it("opens as a centred dialog with search focused on desktop", async () => {
    media["(min-width: 1024px)"] = true;
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    expect(dialog()?.getAttribute("data-variant")).toBe("dialog");
    expect((document.activeElement as HTMLInputElement | null)?.type).toBe("search");
  });

  it("keeps Shift+Tab inside the dialog when 'Needs you' is selected (desktop)", async () => {
    media["(min-width: 1024px)"] = true;
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    const dlg = dialog()!;
    const needsTab = dlg.querySelector("#session-switcher-tab-needs") as HTMLButtonElement;
    await act(() => needsTab.click(), 10);
    expect(needsTab.getAttribute("aria-selected")).toBe("true");
    // The inactive "All" tab is tabIndex=-1, so "Needs you" is the first stop.
    expect(dlg.querySelector("#session-switcher-tab-all")?.getAttribute("tabindex")).toBe("-1");
    needsTab.focus();
    const ev = await key(needsTab, { key: "Tab", shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(dlg.contains(document.activeElement)).toBe(true);
    // Wrapped to the last focusable element (the last card link).
    const links = dlg.querySelectorAll("[data-session-card]");
    expect(document.activeElement).toBe(links[links.length - 1]!);
    // Tab from the last stop wraps forward to the first.
    const fwd = await key(document.activeElement!, { key: "Tab" });
    expect(fwd.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(needsTab);
  });

  it("shows distinct chip labels for names that differ only by suffix", async () => {
    const { container } = await mountWith([
      sess("use-code-cli-0f", { sessionId: "id-peter" }),
      sess("use-code-cli-83"),
      sess("use-code-cli-worktree-session-0f", { sessionId: "w0" }),
      sess("use-code-cli-worktree-session-83", { sessionId: "w8" }),
    ]);
    const labels = Array.from(strip(container)!.querySelectorAll("li a")).map((a) => ({
      text: a.querySelector("span.truncate")?.textContent,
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

  it("uses theme-flipping text tokens on the current chip (dark-mode AA)", async () => {
    const { container } = await mountWith(PROJECT);
    const current = strip(container)!.querySelector('[aria-current="page"]') as HTMLElement;
    expect(current.className).toContain("text-text-primary");
    expect(current.className).not.toContain("text-accent-collaboration");
    const avatar = current.querySelector('span[aria-hidden="true"]') as HTMLElement;
    expect(avatar.className).toContain("text-surface");
    expect(avatar.className).not.toContain("text-white");
    const badge = strip(container)!.querySelector('[data-session-chip="id-po-use-code-cli"] > span.bg-orange') as HTMLElement;
    expect(badge.className).toContain("text-surface");
  });

  it("Alt+K opens the switcher and Ctrl+← / Ctrl+→ navigate, but not while typing", async () => {
    const visits: string[] = [];
    navigate.to = (href) => visits.push(href);
    const { container } = await mountWith(PROJECT);
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    await key(document.body, { code: "ArrowLeft", key: "ArrowLeft", ctrlKey: true });
    expect(visits).toEqual(["/my/session/id-po-use-code-cli", "/my/session/id-james-tunnel"]);

    // Exact modifier only; the old Alt+[ / Alt+] no longer navigate.
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true, shiftKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true, altKey: true });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true, metaKey: true });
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

  it("Ctrl+←/→ selects cards instead of navigating sessions while the switcher is open", async () => {
    const visits: string[] = [];
    navigate.to = (href) => visits.push(href);
    const { container } = await mountWith(PROJECT);
    await act(() => openButton(container).click(), 10);
    expect(dialog()).not.toBeNull();
    await key(document.activeElement ?? document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    await key(document.activeElement ?? document.body, { code: "ArrowLeft", key: "ArrowLeft", ctrlKey: true });
    expect(visits).toEqual([]);
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.hasAttribute("data-session-card")).toBe(true);

    // Closed again: Ctrl+→ is page-level next session once more.
    await key(document, { key: "Escape" });
    await key(document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    expect(visits).toEqual(["/my/session/id-po-use-code-cli"]);
  });

  it("hides the strip while the chat textarea is focused on a coarse pointer", async () => {
    media["(pointer: coarse)"] = true;
    const { container } = await mountWith(PROJECT);
    const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
    await act(() => textarea.focus(), 10);
    expect(strip(container)?.className).toContain("hidden");
    await act(() => textarea.blur(), 10);
    expect(strip(container)?.className).not.toContain("hidden");
  });

  it("keeps the strip while typing with a fine pointer", async () => {
    const { container } = await mountWith(PROJECT);
    const textarea = container.querySelector("#chat-input") as HTMLTextAreaElement;
    await act(() => textarea.focus(), 10);
    expect(strip(container)?.className).not.toContain("hidden");
  });

  it("degrades to a hidden strip when the stream has no peers (no own retry)", async () => {
    globalThis.fetch = mock(async (url: string) => {
      if (String(url).includes("/events")) return new Response(null, { status: 204 });
      return { json: async () => bootInitial } as any;
    }) as any;
    const { container } = render(<SessionView name="peter" initial={bootInitial as any} />);
    await act(() => {}, 20);
    // The page's session stream owns reconnection now; the strip just hides
    // and never crashes or opens a stream of its own.
    expect(strip(container)).toBeNull();
    expect(container.querySelector("[data-switcher-nav]")).toBeNull();
    expect(sse.fetchCalls.some((c) => c.url.includes("/my/api/sessions/events"))).toBe(false);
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

  it("filters to waiting sessions on the Needs you tab", async () => {
    renderOpen();
    await act();
    await act(() => tab("Needs you").click(), 10);
    expect(tab("Needs you").getAttribute("aria-selected")).toBe("true");
    expect(cards().map((c) => c.getAttribute("data-session-card"))).toEqual(["id-po-use-code-cli"]);
    // P3: the reason has its own line; the status line keeps the word.
    expect(cards()[0]?.textContent).toContain("SARAH · Needs you");
    expect(cards()[0]?.querySelector("[data-waiting-reason]")?.textContent).toBe("permission prompt");
  });

  it("says nothing needs you when no session waits", async () => {
    render(
      <SessionSwitcher open onClose={() => {}} list={[sess("peter"), sess("a")]} cur={cur} state="ready" now={null} cwd={CWD} />,
    );
    await act();
    await act(() => tab("Needs you").click(), 10);
    expect(document.body.textContent).toContain("Nothing needs you right now.");
  });

  it("rings only the selected tab and uses a soft 1px focus ring on tabs", async () => {
    renderOpen();
    await act();
    const check = () => {
      for (const t of Array.from(document.querySelectorAll('[role="tab"]'))) {
        const cls = t.className.split(/\s+/);
        const selected = t.getAttribute("aria-selected") === "true";
        expect(cls.includes("ring-1") && cls.includes("ring-border")).toBe(selected);
        expect(cls).toContain("focus-visible:ring-1");
        expect(cls).not.toContain("focus-visible:ring-2");
      }
    };
    check();
    await act(() => tab("Needs you").click(), 10);
    check();
  });

  it("switches tabs with the arrow keys", async () => {
    renderOpen();
    await act();
    await key(tab("All"), { key: "ArrowRight" });
    expect(tab("Needs you").getAttribute("aria-selected")).toBe("true");
    await key(tab("Needs you"), { key: "ArrowLeft" });
    expect(tab("All").getAttribute("aria-selected")).toBe("true");
  });

  it("Ctrl+←/→ selects cards in rendered order, wrapping; Enter target is the focused card", async () => {
    renderOpen();
    await act();
    const ids = cards().map((c) => c.getAttribute("data-session-card"));
    const focused = () => (document.activeElement as HTMLElement | null)?.getAttribute("data-session-card");
    const ctrl = (code: "ArrowLeft" | "ArrowRight") =>
      key(document.activeElement ?? document.body, { code, key: code, ctrlKey: true });

    tab("All").focus();
    const first = await ctrl("ArrowRight");
    expect(first.defaultPrevented).toBe(true);
    expect(focused()).toBe(ids[0]);
    await ctrl("ArrowRight");
    expect(focused()).toBe(ids[1]);
    await ctrl("ArrowLeft");
    await ctrl("ArrowLeft");
    expect(focused()).toBe(ids[ids.length - 1]);
    await ctrl("ArrowRight");
    expect(focused()).toBe(ids[0]);
    // Enter opens the focused card natively: it is a real link to that session.
    expect((document.activeElement as HTMLAnchorElement).getAttribute("href")).toBe("/my/session/id-arch-review");

    // Only Ctrl alone: Ctrl+Shift and Ctrl+Up/Down are not bound.
    await key(document.activeElement!, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true, shiftKey: true });
    await key(document.activeElement!, { code: "ArrowDown", key: "ArrowDown", ctrlKey: true });
    expect(focused()).toBe(ids[0]);
  });

  it("Ctrl+←/→ visibly rings the selected card (not just :focus-visible), moving with each press", async () => {
    renderOpen();
    await act();
    const ids = cards().map((c) => c.getAttribute("data-session-card"));
    const selected = () => document.querySelector('[data-session-card][data-card-selected]');
    const selectedId = () => selected()?.getAttribute("data-session-card");
    const ctrl = (code: "ArrowLeft" | "ArrowRight") =>
      key(document.activeElement ?? document.body, { code, key: code, ctrlKey: true });

    // Nothing is selected before the first Ctrl+Arrow.
    expect(selected()).toBeNull();
    expect(document.querySelectorAll("[data-card-selected]")).toHaveLength(0);

    tab("All").focus();
    await ctrl("ArrowRight");
    expect(selectedId()).toBe(ids[0]);
    // The ring class is unconditional (not focus-visible-gated).
    expect(selected()!.className.split(/\s+/)).toContain("ring-2");
    expect(selected()!.className).toContain("ring-accent-collaboration");
    expect(selected()!.hasAttribute("data-card-selected")).toBe(true);

    await ctrl("ArrowRight");
    expect(selectedId()).toBe(ids[1]);
    expect(document.querySelectorAll('[data-session-card][data-card-selected]')).toHaveLength(1);

    await ctrl("ArrowLeft");
    expect(selectedId()).toBe(ids[0]);

    // Wraps backwards from the first card to the last.
    await ctrl("ArrowLeft");
    expect(selectedId()).toBe(ids[ids.length - 1]);
  });

  it("drops the selection ring when the tab or the search query changes", async () => {
    renderOpen();
    await act();
    const selected = () => document.querySelector('[data-session-card][data-card-selected]');
    tab("All").focus();
    await key(document.activeElement ?? document.body, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    expect(selected()).not.toBeNull();

    await act(() => tab("Needs you").click(), 10);
    expect(selected()).toBeNull();
  });

  it("Ctrl+→ from the search field selects the first card, and Ctrl+← on a tab does not switch tabs", async () => {
    media["(min-width: 1024px)"] = true;
    renderOpen();
    await act(undefined, 10);
    const search = document.querySelector('input[type="search"]') as HTMLInputElement;
    search.focus();
    await key(search, { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    expect((document.activeElement as HTMLElement).getAttribute("data-session-card")).toBe("id-arch-review");

    tab("All").focus();
    await key(tab("All"), { code: "ArrowRight", key: "ArrowRight", ctrlKey: true });
    expect(tab("All").getAttribute("aria-selected")).toBe("true");
  });

  it("searches by name, hero, branch and prompt, with a no-match message", async () => {
    renderOpen();
    await act();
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
    await act(() => backdrop.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true })), 10);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the loading state", async () => {
    render(<SessionSwitcher open onClose={() => {}} list={[]} cur={cur} state="loading" now={null} cwd={CWD} />);
    await act();
    expect(document.body.textContent).toContain("Loading sessions…");
  });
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

  it("renders no switcher at all in the server-rendered page", () => {
    const html = renderToStaticMarkup(<SessionView name="peter" initial={bootInitial as any} />);
    expect(html).not.toContain("Switch session in this project");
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

  it("P1 shouldFade: only when overflowing and not scrolled to the end", () => {
    expect(shouldFade(300, 300, 0)).toBe(false); // fits
    expect(shouldFade(300.5, 300, 0)).toBe(false); // sub-pixel rounding
    expect(shouldFade(600, 300, 0)).toBe(true); // overflows, more to the right
    expect(shouldFade(600, 300, 150)).toBe(true);
    expect(shouldFade(600, 300, 300)).toBe(false); // at the end
    expect(shouldFade(600, 0, 0)).toBe(false); // hidden (typing)
  });

  it("P1 strip toggles the fade from real overflow, re-checked on scroll/resize", async () => {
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
  });

  it("P2 card names are middle-truncated with the full name in title", async () => {
    const long = sess("use-code-cli-fixture-long-session-name-zz");
    const { container } = render(<SessionCard s={long} current={false} now={null} />);
    await act();
    const nameEl = container.querySelector('span[title="use-code-cli-fixture-long-session-name-zz"]')!;
    expect(nameEl.textContent).toBe(middleTruncate("use-code-cli-fixture-long-session-name-zz", CARD_NAME_MAX));
    expect(nameEl.textContent!.endsWith("name-zz")).toBe(true);
    expect(container.querySelector("a")?.getAttribute("aria-label")).toContain("use-code-cli-fixture-long-session-name-zz");
  });

  it("P2 sheet cards use the tighter budget, dialog cards the wider one", async () => {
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
  });

  it("P2 mobile h1 keeps the suffix; full name in title and for screen readers", async () => {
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
  });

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
    expect(reasons[0]!.textContent).toBe("AskUserQuestion");
    expect(reasons[0]!.className).toContain("line-clamp-2");
    expect(reasons[0]!.getAttribute("title")).toContain("Needs you:");
  });
});
