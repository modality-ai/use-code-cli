import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, screen, act } from "reshow-unit";
import SessionView from "../SessionView.client";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { defaultLayout } from "../../../../../lib/layout/default-layout";
import { injectBlockProps } from "../../../../../lib/layout/data";
import { sessionBlockProps } from "../session-block-props";

const bootInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
const entry = (id: number, text: string) => ({ id, role: "user", text });
const entryTexts = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".entry[data-role]:not([data-optimistic])")).map(
    (el) => el.textContent || ""
  );
const sse = createSseTestSession();
const pageData = (initial: any) => ({
  success: true,
  data: { name: "alpha", sessionId: "s1", cwd: "/repo/x", ...initial },
});
/** The layout the page serves: the default one with this page's block props. */
const servedLayout = (initial: any): any =>
  injectBlockProps(defaultLayout, sessionBlockProps("alpha", pageData(initial), initial?.peers));
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;
const setup = (entries: any[]) => {
  sse.reset();
  const initial = { success: true, data: { name: "alpha", entries, online: true, status: "idle" } } as any;
  globalThis.fetch = sse.fetchMock(async (url: string) => {
    if (String(url).includes("/my/api/session")) return { json: async () => initial } as any;
    if (String(url).includes("/my/api/talk")) return { json: async () => ({ success: true, data: { success: true } }) } as any;
    return { json: async () => ({}) } as any;
  });
  return { initial };
};
const push = (payload: unknown) =>
  act(() => { sse.current().push(payload); }, 10);

beforeEach(() => {
  // The layout's blocks are lazy mods (React.lazy, cached after the first
  // resolve): warm them so the lazy boundary settles within act()'s wait.
  void import("../../../../../mods/composer.mod");
  void import("../../../../../mods/session-switcher.mod");
  void import("../../../../../mods/session-header.mod");
  void import("../../../../../mods/context-bar.mod");
  originalFetch = globalThis.fetch;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  if (!(globalThis as any).getComputedStyle) (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  sse.reset();
  globalThis.fetch = sse.fetchMock(async (url: string) => {
    if (String(url).includes("/my/api/session")) {
      const boot = bootInitial;
      return { json: async () => boot ?? { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } } as any;
    }
    if (String(url).includes("/my/api/talk")) {
      return { json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
    }
    return { json: async () => ({}) } as any;
  });
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  if (originalGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
  else (globalThis as any).getComputedStyle = originalGetComputedStyle;
});

describe("recon", () => {
  it("shows optimistic after submit", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={bootInitial} layout={servedLayout({ entries: [], online: true, status: "idle" })} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); });
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
  });

  it("merges an appended-only SSE message by id and ignores the full entries field", async () => {
    const { initial } = setup([entry(0, "alpha"), entry(1, "beta")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    expect(entryTexts(container)).toHaveLength(2);
    await push({
      success: true,
      append: true,
      appended: [entry(2, "gamma")],
      data: { name: "alpha", entries: [], online: true, status: "idle" },
    });
    const rows = entryTexts(container);
    expect(rows.length).toBe(3);
    expect(rows[2]).toContain("gamma");
  });

  it("dedupes repeated ids while preserving file order", async () => {
    const { initial } = setup([entry(0, "alpha"), entry(1, "beta")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await push({
      success: true,
      append: true,
      appended: [entry(1, "bravo"), entry(2, "gamma"), entry(2, "delta")],
      data: { name: "alpha", entries: [], online: true, status: "idle" },
    });
    const rows = entryTexts(container);
    expect(rows.length).toBe(3);
    expect(rows[1]).toContain("bravo");
    expect(rows[2]).toContain("delta");
    expect(rows.some((t) => t.includes("gamma"))).toBe(false);
  });

  it("replaces entries with a full snapshot when append is false", async () => {
    const { initial } = setup([entry(0, "alpha"), entry(1, "beta")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await push({
      success: true,
      append: false,
      data: { name: "alpha", entries: [entry(7, "resync")], online: true, status: "idle" },
    });
    const rows = entryTexts(container);
    expect(rows.length).toBe(1);
    expect(rows[0]).toContain("resync");
  });

  it("treats an empty append as a no-op", async () => {
    const { initial } = setup([entry(0, "alpha"), entry(1, "beta")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await push({
      success: true,
      append: true,
      appended: [],
      data: { name: "alpha", entries: [entry(9, "wrong")], online: true, status: "idle" },
    });
    const rows = entryTexts(container);
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain("alpha");
    expect(rows[1]).toContain("beta");
    expect(rows.some((t) => t.includes("wrong"))).toBe(false);
  });

  it("keeps both appended entries when two messages arrive in one tick", async () => {
    const { initial } = setup([entry(0, "alpha")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    const appendMessage = (e: any) => ({
      success: true,
      append: true,
      appended: [e],
      data: { name: "alpha", entries: [], online: true, status: "idle" },
    });
    await act(() => {
      sse.current().push(appendMessage(entry(1, "beta")));
      sse.current().push(appendMessage(entry(2, "gamma")));
    }, 10);
    const rows = entryTexts(container);
    expect(rows.length).toBe(3);
    expect(rows[1]).toContain("beta");
    expect(rows[2]).toContain("gamma");
  });
});
