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

beforeEach(() => {
  sse.reset();
  // @ts-ignore
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  // @ts-ignore
  globalThis.fetch = sse.fetchMock();
});

afterEach(() => cleanup());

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

  it("omits the waiting reason when the status is not waiting", () => {
    const { container } = render(<SessionsApp initial={[
      { name: "alpha", sessionId: "sid-1", status: "busy", waitingFor: "permission prompt" },
    ]} />);
    act();
    expect(container.textContent).toContain("busy");
    expect(container.textContent).not.toContain("permission prompt");
  });
});
