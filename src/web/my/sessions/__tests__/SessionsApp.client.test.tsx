import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import SessionsApp from "../SessionsApp.client";
import { createSseTestSession } from "../../__tests__/sse-test-stream";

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

  it("shows the waiting reason next to a waiting session", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "waiting", waitingFor: "permission prompt" },
    ]} />);
    expect(container.textContent).toContain("waiting — permission prompt");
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
