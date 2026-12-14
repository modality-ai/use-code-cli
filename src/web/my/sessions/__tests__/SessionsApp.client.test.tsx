import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import SessionsApp from "../SessionsApp.client";
import { defaultLayout } from "../../../../lib/layout/default-layout";
import { injectBlockProps } from "../../../../lib/layout/data";
import { measureCharWidth } from "../PathTail.client";
import { createSseTestSession } from "../../__tests__/sse-test-stream";
import { sessionsBlockProps } from "../page";

const sse = createSseTestSession();

/**
 * Push an SSE payload on every tick until `text` shows up. A single push can
 * land on a stream that a React effect re-run is about to replace, which loses
 * the event; re-pushing makes the wait independent of effect timing.
 */
async function pushUntilText(
  container: HTMLElement,
  push: () => void,
  text: string,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  let seen = container.textContent || "";
  while (!seen.includes(text)) {
    push();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    seen = container.textContent || "";
    if (!seen.includes(text) && Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for "${text}" in: ${seen}`);
    }
  }
}

function expectBreadcrumb(container: HTMLElement) {
  const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement | null;
  expect(nav).not.toBeNull();
  if (!nav) return;
  const home = [...nav.querySelectorAll('a[href="/"]')].find(
    (node) => node.textContent === "Home",
  ) as HTMLAnchorElement | undefined;
  expect(home).not.toBeNull();
  expect(home?.getAttribute("href")).toBe("/");
  expect(nav.querySelector("h1")?.textContent).toBe("Sessions");
}

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  sse.reset();
  // @ts-ignore
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  // @ts-ignore
  globalThis.fetch = sse.fetchMock();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("SessionsApp client", () => {
  it("connects to the renamed sessions events endpoint over POST", async () => {
    render(<SessionsApp initial={[]} />);
    await act();
    expect(sse.fetchCalls[0]?.url).toContain("/my/api/sessions/events");
    expect(sse.fetchCalls[0]?.init?.method).toBe("POST");
    expect(new Headers(sse.fetchCalls[0]?.init?.headers).get("Accept")).toBe("text/event-stream");
  });

  it("renders empty state below the breadcrumb", () => {
    const { container } = render(<SessionsApp initial={[]} />);
    expectBreadcrumb(container);
    expect(container.textContent).toContain("No active sessions");
  });

  it("renders the breadcrumb with session rows", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    expectBreadcrumb(container);
    expect(container.textContent).toContain("alpha");
  });

  it("keeps the breadcrumb when loading fails", async () => {
    const { container } = render(<SessionsApp initial={[]} />);
    await act();
    await pushUntilText(container, () => sse.current().pushRaw("data: not json\n\n"), "Error:");
    expect(container.textContent).toContain("Error:");
    expectBreadcrumb(container);
  });

  it("keeps the live timestamp in the empty state after a load", async () => {
    const { container } = render(<SessionsApp initial={[]} />);
    await act();
    await pushUntilText(container, () => sse.current().push({ data: [] }), "Live · updated");
    expect(container.textContent).toContain("No active sessions");
    expect(container.textContent).toContain("Live · updated");
  });

  it("uses the transcript's waiting wording for a permission prompt", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "waiting", waitingFor: "permission prompt" },
    ]} />);
    // Same vocabulary as RunningIndicator: approval happens in the terminal.
    expect(container.textContent).toContain("Waiting for approval in the terminal");
    expect(container.textContent).not.toContain("waiting —");
    // The session file's own words stay reachable on hover.
    expect(container.querySelector("[data-waiting-reason]")?.getAttribute("title")).toBe("Waiting for approval in the terminal · permission prompt");
  });

  it("says Waiting for you for a non-permission wait", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "waiting", waitingFor: "your reply" },
    ]} />);
    expect(container.textContent).toContain("Waiting for you · your reply");
  });

  it("omits the waiting reason when the status is not waiting", async () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", waitingFor: "permission prompt" },
    ]} />);
    await act();
    expect(container.textContent).toContain("busy");
    expect(container.textContent).not.toContain("permission prompt");
  });
});

describe("SessionsApp grid layout", () => {
  it("renders a responsive grid container with list semantics", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    const list = container.querySelector('[role="list"]') as HTMLElement | null;
    expect(list).not.toBeNull();
    expect(list?.className).toContain("grid");
    expect(list?.className).toContain("grid-cols-1");
    expect(list?.className).toContain("sm:grid-cols-2");
    expect(list?.className).toContain("lg:grid-cols-3");
  });

  it("renders one fixed-size clipped list item per session", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
      { name: "beta", sessionId: "sid-2", status: "idle" },
      { name: "gamma", sessionId: "sid-3", status: "busy" },
    ]} />);
    const cards = [...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];
    expect(cards.length).toBe(3);
    for (const card of cards) {
      expect(card.className).toContain("h-48");
      expect(card.className).toContain("overflow-hidden");
    }
  });

  it("clamps the prompt preview and exposes the full text via title and DOM", () => {
    const lastPrompt = "some prompt " + "word ".repeat(200);
    const cleaned = lastPrompt.trim();
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", lastPrompt },
    ]} />);
    const preview = [...container.querySelectorAll("[title]")].find(
      (el) => el.textContent?.includes("some prompt"),
    ) as HTMLElement | undefined;
    expect(preview).toBeDefined();
    expect(preview?.className).toContain("line-clamp-3");
    expect(preview?.getAttribute("title")).toBe(cleaned);
    // line-clamp is visual only: the full text stays in the DOM.
    expect(container.textContent).toContain(cleaned);
  });

  it("truncates the name link and exposes the full name via title", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    const link = container.querySelector('a[href^="/my/session/"]') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.className).toContain("truncate");
    expect(link?.getAttribute("title")).toBe("alpha");
  });

  it("prefixes the busy status with an aria-hidden hourglass emoji", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
      { name: "beta", sessionId: "sid-2", status: "idle" },
    ]} />);
    const cards = [...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];
    const busy = cards.find((card) => card.textContent?.includes("alpha")) as HTMLElement;
    const idle = cards.find((card) => card.textContent?.includes("beta")) as HTMLElement;
    expect(busy.textContent).toContain("⏳ busy");
    expect(idle.textContent).not.toContain("⏳");
    const emoji = busy.querySelector('[aria-hidden="true"]') as HTMLElement | null;
    expect(emoji).not.toBeNull();
    expect(emoji?.textContent).toContain("⏳");
  });

  it("keeps stop button semantics with a per-session aria-label", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    const btn = container.querySelector('button[aria-label^="Stop session"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("aria-busy")).toBe("false");
    expect(btn?.getAttribute("aria-label")).toBe("Stop session alpha");
  });
});

describe("SessionsApp cwd path", () => {
  const cwd = "/Volumes/GoldenSnake/git/use-code-cli";

  it("keeps the full cwd in title and in the DOM", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", cwd },
    ]} />);
    const el = [...container.querySelectorAll("[title]")].find(
      (node) => node.getAttribute("title") === cwd,
    ) as HTMLElement | undefined;
    expect(el).toBeDefined();
    expect(el?.textContent).toContain(cwd);
  });

  it("elides the cwd from the start, keeping the tail visible", () => {
    // Seed a measured width so the elision path runs (no ResizeObserver needed:
    // the mount effect reads clientWidth once).
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 150 });
    try {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy", cwd },
      ]} />);
      const el = [...container.querySelectorAll("[title]")].find(
        (node) => node.getAttribute("title") === cwd,
      ) as HTMLElement | undefined;
      expect(el).toBeDefined();
      const visible = (el?.querySelector('[aria-hidden="true"]') as HTMLElement | null)?.textContent || "";
      expect(visible.startsWith("…")).toBe(true);
      expect(visible.endsWith("use-code-cli")).toBe(true);
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
      else delete (HTMLElement.prototype as any).clientWidth;
    }
  });

  it("keeps the elision visible in the narrow fallback", () => {
    // Under MIN_TAIL_CHARS only the last segment fits: it must still read as
    // elided ("…/use-code-cli"), never as the whole path.
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 20 });
    try {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy", cwd },
      ]} />);
      const el = [...container.querySelectorAll("[title]")].find(
        (node) => node.getAttribute("title") === cwd,
      ) as HTMLElement | undefined;
      expect(el).toBeDefined();
      const visible = (el?.querySelector('[aria-hidden="true"]') as HTMLElement | null)?.textContent || "";
      expect(visible).toBe("…/use-code-cli");
      expect(visible).not.toBe("use-code-cli");
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
      else delete (HTMLElement.prototype as any).clientWidth;
    }
  });

  const withClientWidth = async <T,>(px: number, run: () => Promise<T> | T): Promise<T> => {
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => px });
    try {
      return await run();
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
      else delete (HTMLElement.prototype as any).clientWidth;
    }
  };

  const withCanvasCharWidth = async <T,>(px: number, run: () => Promise<T> | T): Promise<T> => {
    const proto = window.HTMLCanvasElement.prototype;
    const saved = Object.getOwnPropertyDescriptor(proto, "getContext");
    Object.defineProperty(proto, "getContext", {
      configurable: true,
      value: () => ({ font: "", measureText: (t: string) => ({ width: t.length * px }) }),
    });
    try {
      return await run();
    } finally {
      if (saved) Object.defineProperty(proto, "getContext", saved);
      else delete (proto as any).getContext;
    }
  };

  const visiblePath = (container: HTMLElement) => {
    const el = [...container.querySelectorAll("[title]")].find(
      (node) => node.getAttribute("title") === cwd,
    ) as HTMLElement | undefined;
    return (el?.querySelector('[aria-hidden="true"]') as HTMLElement | null)?.textContent || "";
  };

  const renderTail = async () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", cwd },
    ]} />);
    await act();
    const visible = visiblePath(container);
    await act(async () => { cleanup(); });
    return visible;
  };

  it("derives maxChars from the measured glyph width, falling back to the estimate", async () => {
    // Same 150px box, two fonts: the measured 5px glyph fits far more of the
    // path than the 7.2px estimate (150/7.2 = 20 chars).
    const measured = await withClientWidth(150, () => withCanvasCharWidth(5, renderTail));
    const estimated = await withClientWidth(150, () => withCanvasCharWidth(0, renderTail));
    // Both still elide from the start and keep the tail readable...
    for (const v of [measured, estimated]) {
      expect(v.startsWith("…")).toBe(true);
      expect(v.endsWith("use-code-cli")).toBe(true);
    }
    // ...but the measured font is narrower, so more of the path survives.
    expect(measured.length).toBeGreaterThan(estimated.length);
  });

  it("measureCharWidth returns 0 without an element or without canvas", () => {
    expect(measureCharWidth(null)).toBe(0);
    const el = document.createElement("span");
    const proto = window.HTMLCanvasElement.prototype;
    const saved = Object.getOwnPropertyDescriptor(proto, "getContext");
    Object.defineProperty(proto, "getContext", { configurable: true, value: () => null });
    try {
      expect(measureCharWidth(el)).toBe(0);
    } finally {
      if (saved) Object.defineProperty(proto, "getContext", saved);
      else delete (proto as any).getContext;
    }
  });

  it("renders a dash when no cwd is set", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    const el = [...container.querySelectorAll("[title]")].find(
      (node) => node.getAttribute("title") === "",
    ) as HTMLElement | undefined;
    expect(el).toBeDefined();
    expect(el?.textContent).toContain("-");
  });

  const pathTail = (container: HTMLElement) =>
    container.querySelector("[aria-label='/repo/a/b/c']") as HTMLButtonElement | null;

  const renderTailButton = async () => {
    const view = render(
      <SessionsApp initial={[{ name: "alpha", sessionId: "s1", cwd: "/repo/a/b/c", status: "idle" }]} />,
    );
    await act();
    return view;
  };

  it("PathTail is a real button that shows the full path and exposes it once", async () => {
    const { container } = await renderTailButton();
    const tail = pathTail(container);
    expect(tail).not.toBeNull();
    // A native button: one tab stop that does something, not an inert div.
    expect(tail?.tagName).toBe("BUTTON");
    expect(tail?.getAttribute("type")).toBe("button");
    expect(tail?.getAttribute("aria-label")).toBe("/repo/a/b/c");
    expect(tail?.getAttribute("title")).toBe("/repo/a/b/c");
    expect(tail?.querySelector(".sr-only")).toBeNull();
    const visible = tail?.querySelector("span");
    expect(visible?.getAttribute("aria-hidden")).toBe("true");
    expect(visible?.className).toContain("select-none");
    // jsdom reports no layout width, so the full path is shown (no SSR flash).
    expect(visible?.textContent).toBe("/repo/a/b/c");
  });

  it("PathTail has the app focus-visible ring", async () => {
    const { container } = await renderTailButton();
    const cls = pathTail(container)?.className ?? "";
    for (const c of [
      "focus-visible:outline-none",
      "focus-visible:ring-2",
      "focus-visible:ring-accent-collaboration",
      "focus-visible:ring-offset-2",
      "focus-visible:ring-offset-surface",
    ]) expect(cls).toContain(c);
  });

  it("PathTail copies the full path on click and gives brief feedback", async () => {
    const written: string[] = [];
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (t: string) => { written.push(t); } },
    });
    try {
      const { container } = await renderTailButton();
      const tail = pathTail(container)!;
      await act(async () => { tail.click(); });
      expect(written).toEqual(["/repo/a/b/c"]);
      // The visible copy stays shortened/select-none; the feedback is on the
      // accessible name and title, not extra visible text.
      expect(tail.getAttribute("data-copied")).toBe("true");
      expect(tail.getAttribute("title")).toBe("Copied");
      expect(tail.getAttribute("aria-label")).toBe("/repo/a/b/c (copied)");
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else delete (navigator as any).clipboard;
    }
  });

  it("PathTail does not throw when the clipboard is unavailable", async () => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    try {
      const { container } = await renderTailButton();
      const tail = pathTail(container)!;
      await act(async () => { tail.click(); });
      expect(tail.getAttribute("data-copied")).toBeNull();
      expect(tail.getAttribute("aria-label")).toBe("/repo/a/b/c");
      expect(tail.textContent).toContain("/repo/a/b/c");
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else delete (navigator as any).clipboard;
    }
  });
});

describe("SessionsApp PTY badge", () => {
  const cards = (container: HTMLElement) =>
    [...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];

  it("renders the badge only for a session launched from a terminal", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", launchedBy: "pty" },
      { name: "beta", sessionId: "sid-2", status: "busy", launchedBy: null },
    ]} />);
    const byName = (n: string) => cards(container).find((c) => c.textContent?.includes(n))!;

    const ptyCard = byName("alpha");
    const badge = ptyCard.querySelector('[data-launched-by="pty"]') as HTMLElement | null;
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute("title")).toBe("Launched from terminal");
    expect(badge?.getAttribute("aria-label")).toBe("Launched from terminal");
    expect(badge?.textContent).toContain("PTY");

    const plainCard = byName("beta");
    expect(plainCard.querySelector('[data-launched-by]')).toBeNull();
  });

  it("renders no badge when the field is absent", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy" },
    ]} />);
    expect(container.querySelector('[data-launched-by]')).toBeNull();
  });

  it("marks the badge with the same dashed cue as the session chat input", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", launchedBy: "pty" },
    ]} />);
    const badge = container.querySelector('[data-launched-by="pty"]') as HTMLElement;
    expect(badge.className).toContain("border-dashed");
    expect(badge.className).toContain("border-text-muted/60");
  });

  it("keeps the badge out of the flexible name column so narrow cards stay stable", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", launchedBy: "pty" },
    ]} />);
    const badge = container.querySelector('[data-launched-by="pty"]') as HTMLElement;
    // shrink-0 stops the badge from squeezing the truncating name link, and the
    // link keeps flex-1 + truncate, so the row never reflows on a narrow card.
    expect(badge.className).toContain("shrink-0");
    const link = container.querySelector('a[href^="/my/session/"]') as HTMLElement;
    expect(link.className).toContain("flex-1");
    expect(link.className).toContain("truncate");
  });

  it("shows the badge delivered over the live stream", async () => {
    const { container } = render(<SessionsApp initial={[]} />);
    await act();
    await pushUntilText(
      container,
      () => sse.current().push({ data: [{ name: "gamma", sessionId: "sid-3", status: "busy", launchedBy: "pty" }] }),
      "gamma",
    );
    expect(container.querySelector('[data-launched-by="pty"]')).not.toBeNull();
  });
});

describe("SessionsApp layout cards (V6)", () => {
  const rows = [
    { name: "alpha", sessionId: "sid-1", status: "busy", cwd: "/work/alpha", lastPrompt: "first" },
    { name: "beta", sessionId: "sid-2", status: "idle", cwd: "/work/beta", lastPrompt: "second" },
  ];
  /** The layout the page serves: the default one with the list's props. */
  const layout = () =>
    injectBlockProps(defaultLayout, {
      "sessions-list": {
        heading: "Sessions",
        sessions: rows.map((s) => ({ name: s.name, status: s.status, cwd: s.cwd, lastPrompt: s.lastPrompt })),
      },
    }) as never;

  const stopCalls = () => sse.fetchCalls.filter((c: any) => String(c.url).includes("/my/api/session/stop"));

  it("gives every card the Stop and cwd controls, like legacy", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const cards = [...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];
    expect(cards.length).toBe(2);
    for (const card of cards) {
      expect(card.querySelector('button[aria-label^="Stop session"]')).not.toBeNull();
      // The cwd affordance is PathTail's copy button, labelled with the full path.
      expect(card.querySelector('button[aria-label^="/work/"]')).not.toBeNull();
    }
    // No duplicate controls: the tree is not rendered alongside.
    expect(container.querySelectorAll('[role="listitem"]').length).toBe(2);
    // The rest of the card is intact.
    expect(container.textContent).toContain("alpha");
    expect(container.textContent).toContain("busy");
    expect(container.textContent).toContain("second");
  });

  it("stops the pressed card only: the endpoint gets its session and only it spins", async () => {
    let resolveStop: (v: any) => void = () => {};
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session/stop")) return new Promise((r) => { resolveStop = r; }) as any;
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const alphaStop = container.querySelector('button[aria-label="Stop session alpha"]') as HTMLButtonElement;
    const betaStop = container.querySelector('button[aria-label="Stop session beta"]') as HTMLButtonElement;
    await act(() => { alphaStop.click(); }, 10);

    const calls = stopCalls();
    expect(calls.length).toBe(1);
    expect(JSON.parse(String(calls[0]!.init?.body)).name).toBe("sid-1");
    const now = (label: string) => container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
    expect(now("Stop session alpha").disabled).toBe(true);
    expect(now("Stop session alpha").textContent).toContain("Stopping");
    expect(now("Stop session beta").disabled).toBe(false);
    expect(now("Stop session beta").textContent).toBe("Stop");

    await act(async () => { resolveStop({ ok: true, status: 200, json: async () => ({ success: true }) }); }, 10);
    // The stopped card is gone; the other one is untouched.
    expect(container.querySelector('button[aria-label="Stop session alpha"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Stop session beta"]')).not.toBeNull();
  });

  it("shows an error on the card that failed without removing it", async () => {
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session/stop")) {
        return { ok: false, status: 500, json: async () => ({ success: false, message: "boom" }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    await act(() => { (container.querySelector('button[aria-label="Stop session alpha"]') as HTMLButtonElement).click(); }, 10);

    const card = [...container.querySelectorAll('[role="listitem"]')].find((c) => c.textContent?.includes("alpha")) as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("boom");
    // The other card carries no error, and the list still has both.
    const other = [...container.querySelectorAll('[role="listitem"]')].find((c) => c.textContent?.includes("beta")) as HTMLElement;
    expect(other.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelectorAll('[role="listitem"]').length).toBe(2);
  });

  it("keeps its own Stop and cwd controls", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={injectBlockProps(defaultLayout, sessionsBlockProps(rows)) as never} />);
    await act();
    expect(container.querySelectorAll('button[aria-label^="Stop session"]').length).toBe(2);
    expect(container.querySelectorAll('button[aria-label^="/work/"]').length).toBe(2);
  });
});

describe("SessionsApp layout heading, breadcrumb and live tick (V5/V10)", () => {
  const rows = [{ name: "alpha", sessionId: "sid-1", status: "idle", cwd: "/work/alpha" }];
  const layout = () =>
    injectBlockProps(defaultLayout, {
      "sessions-list": {
        heading: "Sessions",
        sessions: rows.map((s) => ({ name: s.name, status: s.status, cwd: s.cwd })),
      },
    }) as never;

  it("keeps the heading an h1 with the classes, in both trees", async () => {
    const legacy = render(<SessionsApp initial={rows as never} layout={injectBlockProps(defaultLayout, sessionsBlockProps(rows)) as never} />);
    await act();
    const legacyH1 = legacy.container.querySelector('nav[aria-label="Breadcrumb"] h1') as HTMLElement;
    cleanup();
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const h1 = container.querySelector('section[aria-label="Sessions"] h1') as HTMLElement;
    expect(h1).not.toBeNull();
    expect(h1.tagName).toBe("H1");
    for (const cls of ["text-2xl", "font-semibold", "font-display"]) {
      expect(h1.className).toContain(cls);
      expect(legacyH1.className).toContain(cls);
    }
    expect(h1.textContent).toBe("Sessions");
  });

  it("renders the same breadcrumb links as legacy", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    expect(nav).not.toBeNull();
    expect(nav.querySelector('a[href="/"]')?.textContent).toBe("Home");
    expect(nav.querySelector("h1")?.textContent).toBe("Sessions");
  });

  it("draws the live timestamp from the shared tick, not a timer of its own", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    // Nothing before the first tick: SSR markup stays deterministic.
    expect(container.querySelector("[data-live-updated]")).toBeNull();
    const push = (data: unknown[]) =>
      act(() => {
        sse.current().push({ data });
      }, 10);
    await push(rows);
    const first = container.querySelector("[data-live-updated]")?.textContent;
    expect(first).toContain("Live · updated");
    // A later listing moves the same element's text: one tick, page-owned.
    await new Promise((r) => setTimeout(r, 5));
    await push(rows);
    const second = container.querySelector("[data-live-updated]")?.textContent;
    expect(second).toContain("Live · updated");
    expect(container.querySelectorAll("[data-live-updated]").length).toBe(1);
  });
});

describe("identity cues on layout cards (V11)", () => {
  const rows = [
    { name: "term", sessionId: "sid-1", status: "idle", cwd: "/work/term", hero: "PETER", launchedBy: "pty" },
    { name: "owner", sessionId: "sid-2", status: "idle", cwd: "/work/owner", hero: "SARAH" },
    { name: "plain", sessionId: "sid-3", status: "idle", cwd: "/work/plain", hero: "JAMES" },
  ];
  const layout = () =>
    injectBlockProps(defaultLayout, {
      "sessions-list": {
        heading: "Sessions",
        sessions: rows.map((s) => ({ name: s.name, hero: s.hero, launchedBy: s.launchedBy, status: s.status, cwd: s.cwd })),
      },
    }) as never;
  const card = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll("[data-session-card]")].find((c) => c.textContent?.includes(name)) as HTMLElement;

  it("shows the pty pill on terminal-launched cards only", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const pill = card(container, "term").querySelector('[data-launched-by="pty"]');
    expect(pill?.textContent).toContain("PTY");
    expect(pill?.getAttribute("aria-label")).toBe("Launched from terminal");
    expect(card(container, "owner").querySelector('[data-launched-by="pty"]')).toBeNull();
    expect(card(container, "plain").querySelector('[data-launched-by="pty"]')).toBeNull();
  });

  it("keeps the PO card's own look and tag", async () => {
    const { container } = render(<SessionsApp initial={rows as never} layout={layout()} />);
    await act();
    const po = card(container, "owner");
    expect(po.getAttribute("data-look")).toBe("po");
    expect(po.querySelector("[data-po-tag]")?.textContent).toBe("PO");
    expect(card(container, "plain").getAttribute("data-look")).toBeNull();
    expect(card(container, "plain").querySelector("[data-po-tag]")).toBeNull();
  });
});
