import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { render, act, cleanIt } from "reshow-unit";
import React from "react";
import SessionsApp from "../SessionsApp.client";
import { SessionStatusLine } from "../no-reply-needed";
import { measureCharWidth } from "../PathTail.client";
import { createSseTestSession } from "../../__tests__/sse-test-stream";
import { installFakeSessionStorage, pinUrl } from "../../../../lib/testing/fake-session-storage";
import * as wayBack from "../../../../lib/web/return-point";
import { named } from "../../../../lib/__tests__/named-cases";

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
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

/** Between two cases of one test. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  sse.reset();
  globalThis.fetch = sse.fetchMock();
};
describe("SessionStatusLine", () => {
  const line = (asksUser: string) => <SessionStatusLine s={{ sessionId: "s1", name: "asks", status: "idle", asksUser }} now={null} />;
  const answerWith = (success: boolean) => {
    globalThis.fetch = (async () => Response.json({ success }, { status: success ? 200 : 409 })) as unknown as typeof fetch;
  };

  it("a failed or finished save applies to its own question only", async () => {
    const { container, rerender } = render(line("Ship it now?"));
    const button = () => container.querySelector<HTMLButtonElement>("[data-no-reply-needed]");
    answerWith(false);
    await act(() => button()!.click(), 20);
    expect(button()!.textContent).toBe("Not saved, retry");
    await act(() => rerender(line("Delete the old table?")), 10);
    expect(button()!.textContent).toBe("No reply needed");

    answerWith(true);
    await act(() => button()!.click(), 20);
    expect(button()).toBeNull();
    expect(container.textContent).toBe("- · idle");
    await act(() => rerender(line("Restart it?")), 10);
    expect(button()!.textContent).toBe("No reply needed");
  });
});

describe("SessionsApp client", () => {
  it("connects to the renamed sessions events endpoint over POST", async () => {
    render(<SessionsApp initial={[]} />);
    await act();
    expect(sse.fetchCalls[0]?.url).toContain("/my/api/sessions/events");
    expect(sse.fetchCalls[0]?.init?.method).toBe("POST");
    expect(new Headers(sse.fetchCalls[0]?.init?.headers).get("Accept")).toBe("text/event-stream");
  });

  it("the breadcrumb and the create link are there, empty or not", async () => {
    await named("renders empty state below the breadcrumb", async () => {
      const { container } = render(<SessionsApp initial={[]} />);
      expectBreadcrumb(container);
      expect(container.textContent).toContain("No active sessions");
    });
    fresh();
    await named("renders the create-session icon beside the breadcrumb, outside the nav", async () => {
      const { container } = render(<SessionsApp initial={[]} />);
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]')!;
      const icon = container.querySelector('a[aria-label="Create session"]') as HTMLAnchorElement | null;
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("href")).toBe("/my/projects?from=session-create");
      expect(icon!.getAttribute("title")).toBe("Create session");
      expect(nav.contains(icon)).toBe(false);
      expect(icon!.querySelector("svg")).not.toBeNull();
      expect(icon!.className).toContain("h-11 w-11");
    });
    fresh();
    await named("renders a Create a session button in the empty state", async () => {
      const { container } = render(<SessionsApp initial={[]} />);
      const button = container.querySelector('a[href="/my/projects?from=session-create"]:not([aria-label])') as HTMLAnchorElement | null;
      expect(button).not.toBeNull();
      expect(button!.textContent).toContain("Create a session");
      expect(button!.className).toContain("rounded-pill");
      expect(button!.className).toContain("h-11");
      expect(button!.querySelector("svg")).not.toBeNull();
      // The primary pill is not shown once sessions exist.
      cleanIt({ withoutJsdom: true });
      const list = render(<SessionsApp initial={[{ name: "alpha", sessionId: "sid-1" }]} />);
      expect((list.container as HTMLElement).querySelector('a[href="/my/projects?from=session-create"]:not([aria-label])')).toBeNull();
    });
    fresh();
    await named("renders the breadcrumb with session rows", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy" },
      ]} />);
      expectBreadcrumb(container);
      expect(container.textContent).toContain("alpha");
    });
  });

  it("a failed load keeps the breadcrumb and the create link", async () => {
    await named("keeps the create-session icon in the error state", async () => {
      const { container } = render(<SessionsApp initial={[]} />);
      await act();
      await pushUntilText(container, () => sse.current().pushRaw("data: not json\n\n"), "Error:");
      expect(container.querySelector('a[aria-label="Create session"]')).not.toBeNull();
    });
    fresh();
    await named("keeps the breadcrumb when loading fails", async () => {
      const { container } = render(<SessionsApp initial={[]} />);
      await act();
      await pushUntilText(container, () => sse.current().pushRaw("data: not json\n\n"), "Error:");
      expect(container.textContent).toContain("Error:");
      expectBreadcrumb(container);
    });
  });

  it("keeps the live timestamp in the empty state after a load", async () => {
    const { container } = render(<SessionsApp initial={[]} />);
    await act();
    await pushUntilText(container, () => sse.current().push({ data: [] }), "Live · updated");
    expect(container.textContent).toContain("No active sessions");
    expect(container.textContent).toContain("Live · updated");
  });

  it("says what a waiting session waits for, and only while it waits", async () => {
    await named("uses the transcript's waiting wording for a permission prompt", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "waiting", waitingFor: "permission prompt" },
      ]} />);
      // Same vocabulary as RunningIndicator: approval happens in the terminal.
      expect(container.textContent).toContain("Waiting for approval in the terminal");
      expect(container.textContent).not.toContain("waiting —");
      // The session file's own words stay reachable on hover.
      expect(container.querySelector("[data-waiting-reason]")?.getAttribute("title")).toBe("Waiting for approval in the terminal · permission prompt");
    });
    fresh();
    await named("says Waiting for you for a non-permission wait", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "waiting", waitingFor: "your reply" },
      ]} />);
      expect(container.textContent).toContain("Waiting for you · your reply");
    });
    fresh();
    await named("omits the waiting reason when the status is not waiting", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy", waitingFor: "permission prompt" },
      ]} />);
      await act();
      expect(container.textContent).toContain("busy");
      expect(container.textContent).not.toContain("permission prompt");
    });
  });
});

describe("SessionsApp grid layout", () => {
  it("a cut prompt or name stays readable in full", async () => {
    await named("clamps the prompt preview and exposes the full text via title and DOM", async () => {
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
    fresh();
    await named("truncates the name link and exposes the full name via title", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy" },
      ]} />);
      const link = container.querySelector('a[href^="/my/session/"]') as HTMLAnchorElement | null;
      expect(link).not.toBeNull();
      expect(link?.className).toContain("truncate");
      expect(link?.getAttribute("title")).toBe("alpha");
    });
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
});

describe("SessionsApp cwd path", () => {
  const cwd = "/Volumes/GoldenSnake/git/use-code-cli";

  it("the cwd is elided from the start, whole in the title, and a dash when unset", async () => {
    await named("keeps the full cwd in title and in the DOM", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy", cwd },
      ]} />);
      const el = [...container.querySelectorAll("[title]")].find(
        (node) => node.getAttribute("title") === cwd,
      ) as HTMLElement | undefined;
      expect(el).toBeDefined();
      expect(el?.textContent).toContain(cwd);
    });
    fresh();
    await named("elides the cwd from the start, keeping the tail visible", async () => {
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
    fresh();
    await named("keeps the elision visible in the narrow fallback", async () => {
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
    fresh();
    await named("renders a dash when no cwd is set", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy" },
      ]} />);
      const el = [...container.querySelectorAll("[title]")].find(
        (node) => node.getAttribute("title") === "",
      ) as HTMLElement | undefined;
      expect(el).toBeDefined();
      expect(el?.textContent).toContain("-");
    });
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
    await act(async () => { cleanIt({ withoutJsdom: true }); });
    return visible;
  };

  it("the cut follows the measured glyph width, or the estimate without one", async () => {
    await named("derives maxChars from the measured glyph width, falling back to the estimate", async () => {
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
    fresh();
    await named("measureCharWidth returns 0 without an element or without canvas", async () => {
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

  it("PathTail copies the full path on click, and does nothing without a clipboard", async () => {
    await named("PathTail copies the full path on click and gives brief feedback", async () => {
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
    fresh();
    await named("PathTail does not throw when the clipboard is unavailable", async () => {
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
});

describe("SessionsApp PTY badge", () => {
  const cards = (container: HTMLElement) =>
    [...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];

  it("the badge marks only sessions launched from a terminal", async () => {
    await named("renders the badge only for a session launched from a terminal", async () => {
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
    fresh();
    await named("renders no badge when the field is absent", async () => {
      const { container } = render(<SessionsApp initial={[
        { name: "alpha", sessionId: "sid-1", status: "busy" },
      ]} />);
      expect(container.querySelector('[data-launched-by]')).toBeNull();
    });
    fresh();
    await named("shows the badge delivered over the live stream", async () => {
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
});


describe("way back (Phase 20)", () => {
  let fake: ReturnType<typeof installFakeSessionStorage>;
  let unpin: () => void = () => {};
  beforeEach(() => {
    fake = installFakeSessionStorage();
    unpin = pinUrl("http://localhost/my/sessions");
    wayBack.resetReturnPointForTests();
  });
  afterEach(() => {
    fake.restore();
    unpin();
    wayBack.resetReturnPointForTests();
  });

  it("passes returnFor (its own key) and registers the human label 'Sessions'", async () => {
    const here = wayBack.herePath("/x");
    expect(here).toBe("/my/sessions");
    wayBack.recordNavigation("/my/notifications", here);
    const { container } = await Promise.resolve(render(<SessionsApp initial={[]} />));
    await act(() => {}, 10);
    const chip = container.querySelector("[data-crumb-chip]");
    expect(chip?.getAttribute("href")).toBe("/my/notifications");
    // A page left from here offers its human label, never a raw path.
    wayBack.recordNavigation(here, "/my/elsewhere");
    const rec = wayBack.originOf("/my/elsewhere");
    expect(rec?.label).toBe('Sessions');
    expect(rec?.label).not.toContain("/");
  });
});

describe("S5: Stop session asks first", () => {
  const stops = () => sse.fetchCalls.filter((c) => c.url === "/my/api/session/stop");
  const stopButton = (c: HTMLElement) => c.querySelector('button[aria-label="Stop session alpha"]') as HTMLButtonElement;
  const confirmDialog = () => document.querySelector('[role="dialog"][aria-labelledby="confirm-dialog-title"]') as HTMLElement | null;
  const confirmButton = (label: "Stop session" | "Cancel") =>
    Array.from(confirmDialog()?.querySelectorAll("button") ?? []).find((b) => b.textContent === label) as HTMLButtonElement;
  const tick = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const escape = async () => {
    const win = (document.defaultView ?? (globalThis as any).window) as any;
    await act(async () => { document.activeElement!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await tick();
  };
  const renderRow = (strict = false) => {
    globalThis.fetch = sse.fetchMock(async () => ({ ok: true, json: async () => ({ success: true }) }));
    const app = <SessionsApp initial={[{ name: "alpha", sessionId: "sid-1", status: "busy" }]} />;
    return render(strict ? <React.StrictMode>{app}</React.StrictMode> : app);
  };

  it("a click on Stop opens the confirm, naming the session, and sends NOTHING; focus starts on Cancel", async () => {
    const { container } = renderRow();
    await act(async () => { stopButton(container).click(); });
    await tick();
    expect(stops()).toEqual([]);
    expect(document.getElementById("confirm-dialog-title")!.textContent).toBe("Stop session alpha?");
    expect(confirmDialog()!.textContent).toContain("Its Claude process ends. If it has any messages, you can resume it later.");
    expect(confirmButton("Stop session")).toBeDefined();
    expect(document.activeElement).toBe(confirmButton("Cancel"));
  });

  it("Cancel and Escape send nothing and close; Cancel returns focus to Stop", async () => {
    await named("Cancel sends nothing and returns focus to the Stop button", async () => {
      const { container } = renderRow();
      await act(async () => { stopButton(container).click(); });
      await tick();
      await act(async () => { confirmButton("Cancel").click(); });
      await tick();
      expect(stops()).toEqual([]);
      expect(confirmDialog()).toBeNull();
      expect(document.activeElement).toBe(stopButton(container));
    });
    fresh();
    await named("Escape sends nothing", async () => {
      const { container } = renderRow();
      await act(async () => { stopButton(container).click(); });
      await tick();
      await escape();
      expect(stops()).toEqual([]);
      expect(confirmDialog()).toBeNull();
    });
  });

  it("confirming sends exactly ONE stop POST, in StrictMode too", async () => {
    for (const strict of [false, true]) await named(strict ? "StrictMode" : "plain", async () => {
      fresh();
      const { container } = renderRow(strict);
      await act(async () => { stopButton(container).click(); });
      await tick();
      await act(async () => { confirmButton("Stop session").click(); });
      await tick(20);
      expect(stops()).toHaveLength(1);
      expect(JSON.parse(String(stops()[0]!.init?.body))).toEqual({ name: "sid-1", confirmed: true });
      expect(confirmDialog()).toBeNull();
    });
  });

  /** Two rows; the stop request answers with `reply`. */
  const renderTwo = (reply: () => Promise<Response>) => {
    globalThis.fetch = sse.fetchMock(reply);
    return render(<SessionsApp initial={[{ name: "alpha", sessionId: "sid-1", lastPrompt: "do it" }, { name: "beta", sessionId: "sid-2" }]} />).container;
  };
  const stopRow = async (c: HTMLElement, name: string) => {
    await act(async () => { (c.querySelector(`button[aria-label="Stop session ${name}"]`) as HTMLElement).click(); });
    await tick();
    await act(async () => { confirmButton("Stop session").click(); });
    await tick(20);
  };
  const alerts = (c: HTMLElement) => Array.from(c.querySelectorAll('[role="alert"]')).map((a) => a.textContent);

  it("a failed stop keeps the row, says why there, and gives the focus back; the next attempt clears it", async () => {
    const failures: Record<string, [() => Promise<Response>, string]> = {
      "HTTP error without a reason": [async () => new Response("", { status: 502 }), "request failed (502)"],
      "success false": [async () => Response.json({ success: false, error: "not permitted" }), "not permitted"],
      "no network": [async () => { throw new Error("Failed to fetch"); }, "Failed to fetch"],
    };
    for (const [name, [failure, reason]] of Object.entries(failures)) await named(name, async () => {
      fresh();
      let reply = failure;
      const c = renderTwo(() => reply());
      await stopRow(c, "alpha");
      expect(alerts(c)).toEqual([`Could not stop alpha: ${reason}`]);
      expect(c.querySelector('[role="alert"]')!.closest('[role="listitem"]')!.contains(stopButton(c))).toBe(true);
      expect(stopButton(c).disabled).toBe(false);
      expect(document.activeElement).toBe(stopButton(c));
      reply = async () => Response.json({ success: true });
      await stopRow(c, "beta");
      expect(alerts(c)).toEqual([]);
      expect(Array.from(c.querySelectorAll('[role="listitem"] a')).map((a) => a.textContent)).toEqual(["alpha"]);
    });
  });

  /** Chrome takes the focus off a disabled button; happy-dom does not, not even by blur(). */
  const dropFocus = () => {
    const elsewhere = document.body.appendChild(document.createElement("button"));
    elsewhere.focus();
    elsewhere.remove();
    expect(document.activeElement).toBe(document.body);
  };

  it("once a session is stopped, focus goes to the next row's Stop, else the previous, else Create a session, unless the person moved on", async () => {
    const cases: Record<string, { rows: string[]; stop: string; lands: string; moved?: boolean }> = {
      "the next row": { rows: ["a", "b", "c"], stop: "b", lands: "Stop session c" },
      "the last row: the previous one": { rows: ["a", "b", "c"], stop: "c", lands: "Stop session b" },
      "the only row": { rows: ["a"], stop: "a", lands: "Create a session" },
      "moved on": { rows: ["a", "b", "c"], stop: "b", lands: "a", moved: true },
    };
    const label = (el: Element | null) => el?.getAttribute("aria-label") ?? el?.textContent;
    for (const [name, { rows, stop, lands, moved }] of Object.entries(cases))
      for (const live of [false, true]) await named(`${name}, by the ${live ? "live list" : "answer"}`, async () => {
        fresh();
        let release!: (r: Response) => void;
        globalThis.fetch = sse.fetchMock(() => new Promise<Response>((r) => { release = r; }));
        const list = rows.map((n) => ({ name: n, sessionId: `sid-${n}` }));
        const c = render(<SessionsApp initial={list} />).container;
        const names = () => Array.from(c.querySelectorAll('[role="listitem"] a')).map((x) => x.textContent!);
        const left = rows.filter((n) => n !== stop);
        await stopRow(c, stop);
        dropFocus();
        if (moved) c.querySelector<HTMLElement>('[role="listitem"] a')!.focus();
        if (live) {
          await act(async () => { sse.current().push({ data: list.filter((s) => s.name !== stop) }); });
          await tick();
          expect(names()).toEqual(left);
        }
        // Gone from the live list first: the stop then finds no session.
        await act(async () => release(live ? Response.json({ success: false, error: "session not found" }, { status: 404 }) : Response.json({ success: true })));
        await tick();
        expect(names()).toEqual(left);
        expect(label(document.activeElement)).toBe(lands);
      });
  });

  it("while one stop runs no other can start, and a confirm already open says so", async () => {
    let release!: (r: Response) => void;
    globalThis.fetch = sse.fetchMock(() => new Promise<Response>((r) => { release = r; }));
    const c = render(<SessionsApp initial={["alpha", "gamma", "beta"].map((name, i) => ({ name, sessionId: `sid-${i + 1}` }))} />).container;
    const buttons = () => Array.from(c.querySelectorAll<HTMLButtonElement>('button[aria-label^="Stop session"]'));
    const locked = () => buttons().map((b) => [b.disabled, b.textContent]);
    await act(async () => { stopButton(c).click(); });
    await tick();
    // One render: beta's confirm opens as alpha's stop starts.
    await act(async () => { confirmButton("Stop session").click(); buttons()[2]!.click(); });
    await tick();
    expect(locked()).toEqual([[true, "Stopping…"], [true, "Stop"], [true, "Stop"]]);
    expect(document.getElementById("confirm-dialog-title")!.textContent).toBe("Stop session beta?");
    await act(async () => { confirmButton("Stop session").click(); });
    await tick();
    expect(alerts(c)).toEqual(["Could not stop beta: another stop is still running"]);
    expect(stops().map((s) => JSON.parse(String(s.init?.body)).name)).toEqual(["sid-1"]);
    dropFocus();
    await act(async () => release(Response.json({ success: true })));
    await tick();
    expect(locked()).toEqual([[false, "Stop"], [false, "Stop"]]);
    // Back to beta, which failed, not to the row after alpha.
    expect(document.activeElement).toBe(buttons()[1]!);
  });
});
