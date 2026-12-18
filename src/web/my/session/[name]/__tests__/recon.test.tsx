import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, screen, act } from "reshow-unit";
import SessionView from "../SessionView.client";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

const bootInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
const entry = (id: number, text: string) => ({ id, role: "user", text });
const entryTexts = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".entry[data-role]:not([data-optimistic])")).map(
    (el) => el.textContent || ""
  );
const sse = createSseTestSession();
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
    const { container } = render(<SessionView name="Debug --init" initial={bootInitial} />);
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

describe("recon with an uploaded image", () => {
  const IMG = "/tmp/uploads/a.png";
  // The upload endpoint the ChatInput posts to, then the talk endpoint.
  const setupWithUpload = (entries: any[] = [entry(0, "alpha")]) => {
    sse.reset();
    const initial = { success: true, data: { name: "alpha", entries, online: true, status: "idle" } } as any;
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/upload"))
        return { ok: true, json: async () => ({ success: true, path: IMG }) } as any;
      if (String(url).includes("/my/api/talk"))
        return { json: async () => ({ success: true, data: { success: true } }) } as any;
      if (String(url).includes("/my/api/session")) return { json: async () => initial } as any;
      return { json: async () => ({}) } as any;
    });
    return { initial };
  };
  const uploadImage = async (container: HTMLElement) => {
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "a.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    const ChangeEvent = (fileInput.ownerDocument.defaultView as any).Event;
    await act(() => { fileInput.dispatchEvent(new ChangeEvent("change", { bubbles: true })); }, 20);
  };
  const send = async (container: HTMLElement, text: string) => {
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = text;
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 20);
  };
  const pushUser = (id: number, text: string) =>
    push({
      success: true,
      append: true,
      appended: [entry(id, text)],
      data: { name: "alpha", entries: [], online: true, status: "idle" },
    });

  it("reconciles once the server records the [image: …] marker", async () => {
    const { initial } = setupWithUpload();
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await uploadImage(container);
    await send(container, "look at this");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    await pushUser(2, `look at this\n\n[image: ${IMG}]`);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
    const rows = entryTexts(container);
    expect(rows.filter((t) => t.includes("look at this")).length).toBe(1);
  });

  it("reconciles the talk path, which also appends the Read instruction line", async () => {
    const { initial } = setupWithUpload();
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await uploadImage(container);
    await send(container, "look at this");
    await pushUser(2, `look at this\n\n[image: ${IMG}]\n\nRead the attached image with the Read tool before answering: ${IMG}`);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });

  it("a text-only send still needs an exact match", async () => {
    const { initial } = setup([]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await send(container, "plain message");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    // A different text that merely shares the prefix must not evict it.
    await pushUser(2, "plain message with more words");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    await pushUser(3, "plain message");
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });

  it("reconciles a text-only send whose typed path talk rewrote inline", async () => {
    const { initial } = setup([]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await send(container, "look at ~/shot.png, then fix it");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    await pushUser(2, `look at [image: ${IMG}], then fix it\n\nRead the attached image with the Read tool before answering: ${IMG}`);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });

  it("keeps the baseId guard: an older identical entry does not evict", async () => {
    const { initial } = setupWithUpload([entry(0, "alpha")]);
    const { container } = render(<SessionView name="alpha" initial={initial} />);
    await act();
    await uploadImage(container);
    await send(container, "look at this");
    // Same text and marker, but at an id the transcript already had before sending.
    await pushUser(0, `look at this\n\n[image: ${IMG}]`);
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
  });
});
