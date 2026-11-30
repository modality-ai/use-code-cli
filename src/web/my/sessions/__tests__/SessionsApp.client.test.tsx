import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import SessionsApp from "../SessionsApp.client";

let capturedUrl: string | null = null;
let capturedSse: any = null;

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
  capturedUrl = null;
  capturedSse = null;
  // @ts-ignore
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  // @ts-ignore
  globalThis.EventSource = class {
    constructor(url: string) { capturedUrl = url; capturedSse = this; }
    onmessage: any = null;
    onerror: any = null;
    readyState = 1;
    close() {}
    addEventListener() {}
  } as any;
});

afterEach(() => cleanup());

describe("SessionsApp client", () => {
  it("connects to the renamed sessions events endpoint", () => {
    render(<SessionsApp initial={[]} />);
    expect(capturedUrl).not.toBeNull();
    expect(String(capturedUrl)).toContain("/my/api/sessions/events");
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
    await act(() => {
      capturedSse.onmessage({ data: "not json" });
    }, 10);
    expect(container.textContent).toContain("Error:");
    expectBreadcrumb(container);
  });

  it("keeps the live timestamp in the empty state after a load", async () => {
    const { container } = render(<SessionsApp initial={[]} />);
    await act(() => {
      capturedSse.onmessage({ data: JSON.stringify({ data: [] }) });
    }, 10);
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
