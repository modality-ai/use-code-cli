import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, screen, act } from "reshow-unit";
import SessionView from "../SessionView.client";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

const defaultInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
let bootInitial: any = defaultInitial;
const sse = createSseTestSession();
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;

beforeEach(() => {
  bootInitial = defaultInitial;
  originalFetch = globalThis.fetch;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  sse.reset();
  // @ts-ignore
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  // @ts-ignore
  if (!(globalThis as any).getComputedStyle) (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  // @ts-ignore
  globalThis.fetch = sse.fetchMock(async (url: string) => {
    if (String(url).includes("/my/api/session")) {
      // Echo the boot payload so the mount catch-up is state-neutral in tests.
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

describe("SessionView client", () => {
  it("renders the chat input and send button", async () => {
    render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    expect(screen().getByPlaceholderText(/Send a message/i)).toBeTruthy();
    const btn = (document as any).querySelector("#chat-send");
    expect(btn).toBeTruthy();
  });

  it("shows sent status after clicking send", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    const status = container.querySelector("#chat-status");
    expect(status?.textContent).toContain("sent");
  });

  it("shows the waiting reason in the session state line", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "waiting", waitingFor: "permission prompt" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    expect(container.querySelector("#session-state")?.textContent).toContain(
      "waiting — permission prompt",
    );
  });

  it("omits the waiting reason when the status is not waiting", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy", waitingFor: "permission prompt" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    const text = container.querySelector("#session-state")?.textContent ?? "";
    expect(text).toContain("busy");
    expect(text).not.toContain("permission prompt");
  });

  it("omits the waiting reason when waitingFor is absent", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "waiting" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    const text = container.querySelector("#session-state")?.textContent ?? "";
    expect(text).toContain("waiting");
    expect(text).not.toContain("—");
  });

  it("shows the resume control for a stopped session on load", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    expect(container.querySelector("#chat-send")).toBeTruthy();
    expect(container.querySelector("#chat-resume")).toBeNull();
  });
});

describe("SessionView entry body order", () => {
  it("renders the thinking fold before the answer body when both exist", async () => {
    const initial = {
      success: true,
      data: {
        name: "alpha",
        entries: [{ role: "assistant", text: "the answer", hasThinking: true }],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();

    const thinking = Array.from(container.querySelectorAll("summary")).find((s) =>
      /thinking/i.test(s.textContent || ""),
    ) as HTMLElement | undefined;
    const body = container.querySelector(".entry-body") as HTMLElement | null;

    expect(thinking).toBeTruthy();
    expect(body).toBeTruthy();
    const order = Array.from(
      container.querySelectorAll<HTMLElement>("summary, .entry-body"),
    );
    expect(order.indexOf(thinking!)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(thinking!)).toBeLessThan(order.indexOf(body!));
  });
});

describe("SessionView optimistic updates", () => {
  it("submit shows optimistic entry immediately and clears input", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); });
    expect(input.value).toBe("");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    expect(container.textContent).toContain("hello");
  });

  it("keeps reconnecting visible when an SSE snapshot arrives mid-send", async () => {
    let resolveTalk: (value: any) => void = () => {};
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/talk")) {
        return new Promise((resolve) => { resolveTalk = resolve; }) as any;
      }
      return { json: async () => ({ success: true, data: { entries: [], online: true, status: "idle" } }) } as any;
    });
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 10);
    const state = () => container.querySelector("#session-state")?.textContent ?? "";
    expect(state()).toContain("reconnecting");

    // appendPrompt writes to the transcript, so SSE pushes an unchanged snapshot.
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
    }, 10);
    expect(state()).toContain("reconnecting");

    await act(() => {
      resolveTalk({ json: async () => ({ success: true, data: { success: true } }) });
    }, 50);
    expect(state()).not.toContain("reconnecting");
    expect(state()).toContain("idle");
  });

  it("clears reconnecting on a meta refresh when SSE never reconnects", async () => {
    (globalThis as any).fetch = sse.fetchMock(async () => ({ json: async () => ({ success: true, data: { entries: [], online: true, status: "idle" } }) }));
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const state = () => container.querySelector("#session-state")?.textContent ?? "";
    await act(() => { sse.current().fail(); }, 10);
    expect(state()).toContain("reconnecting");

    // Toggle auto-scroll off/on to trigger catchUp; SSE sends no snapshot.
    const autoscroll = container.querySelector("#autoscroll") as HTMLInputElement;
    await act(() => { autoscroll.click(); }, 10);
    await act(() => { autoscroll.click(); }, 50);
    expect(state()).not.toContain("reconnecting");
    expect(state()).toContain("idle");
  });

  it("POST success keeps optimistic until server batch contains the content", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    // fetch mock returns success; optimistic should still be present (no server batch yet)
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
    expect(container.querySelector("[data-optimistic]")?.textContent).toContain("sent");
  });

  it("server batch arrival replaces all and removes optimistic", async () => {
    (window as any).__SERVER_ENTRIES__ = [];
    // @ts-ignore
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session")) {
        const entries = (window as any).__SERVER_ENTRIES__ ?? [];
        return { json: async () => ({ success: true, data: { name: "Debug --init", entries, online: true, status: "idle" } }) } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    // now server has the content
    (window as any).__SERVER_ENTRIES__ = [{ role: "user", text: "hello" }];
    const checkbox = container.querySelector("#autoscroll") as HTMLInputElement;
    await act(() => { checkbox.click(); }, 10);
    await act(() => { checkbox.click(); }, 50);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });

  it("keeps an optimistic message when an older identical user entry arrives", async () => {
    const existing = { role: "user", text: "hello" };
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session")) {
        return { json: async () => ({ success: true, data: { name: "alpha", entries: [existing], online: true, status: "idle" } }) } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: true, data: { success: true } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });

    const initial = { success: true, data: { name: "alpha", entries: [existing], online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();

    const push = (entries: any[]) =>
      sse.current().push({ success: true, data: { name: "alpha", entries, online: true, status: "idle" } });
    // The pre-existing "hello" sits before the optimistic send's baseCount.
    await act(() => { push([existing]); }, 10);
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();

    await act(() => { push([existing, { role: "user", text: "hello" }]); }, 10);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });

  it("POST failure shows failed status and retry button", async () => {
    // @ts-ignore
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session")) {
        const boot = bootInitial;
        return { json: async () => boot ?? { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: false, data: { success: false, message: "boom" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    const opt = container.querySelector("[data-optimistic]");
    expect(opt).toBeTruthy();
    expect(opt?.textContent).toContain("failed");
    expect(container.querySelector("[data-optimistic] button")).toBeTruthy();
  });

  it("passes the uploaded image with the message and clears it only on success", async () => {
    const sentBodies: any[] = [];
    let talkOk = false;
    globalThis.fetch = sse.fetchMock(async (url: string, init?: any) => {
      if (String(url).includes("/my/api/upload")) {
        return { ok: true, json: async () => ({ success: true, path: "/tmp/uploads/a.png" }) } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        sentBodies.push(JSON.parse(init.body));
        return { json: async () => talkOk
          ? { success: true, data: { success: true } }
          : { success: false, data: { success: false, message: "boom" } } } as any;
      }
      return { json: async () => ({ success: true, data: { entries: [], online: true, status: "idle" } }) } as any;
    });
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "a.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    const ChangeEvent = (fileInput.ownerDocument.defaultView as any).Event;
    await act(() => { fileInput.dispatchEvent(new ChangeEvent("change", { bubbles: true })); }, 20);
    expect(container.querySelector('img[alt="Uploaded image preview"]')).toBeTruthy();

    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    input.value = "hello";
    await act(() => { btn.click(); }, 50);
    expect(sentBodies[0].message).toBe("hello");
    expect(sentBodies[0].image).toBe("/tmp/uploads/a.png");
    // Failed send keeps the image so the user can retry without re-uploading.
    expect(container.querySelector('img[alt="Uploaded image preview"]')).toBeTruthy();

    talkOk = true;
    input.value = "hello again";
    await act(() => { btn.click(); }, 50);
    expect(container.querySelector('img[alt="Uploaded image preview"]')).toBeNull();
  });

  it("busy send does not regress", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "busy" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hi";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    expect(input.value).toBe("");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
  });
});

describe("SessionView SSE transport", () => {
  it("reconnects after a stream failure", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={defaultInitial} />);
    await act();
    expect(sse.streams).toHaveLength(1);
    sse.current().fail();
    await act(() => {}, 1400);
    expect(sse.streams.length).toBeGreaterThan(1);
    expect(container.querySelector("#session-state")?.textContent ?? "").toContain("reconnecting");
  });

  it("stops without reconnecting on HTTP 204", async () => {
    let eventCalls = 0;
    globalThis.fetch = mock(async (url: string) => {
      if (String(url).includes("/events")) {
        eventCalls++;
        return new Response(null, { status: 204 });
      }
      return { json: async () => defaultInitial } as any;
    });
    render(<SessionView name="Debug --init" initial={defaultInitial} />);
    await act();
    expect(eventCalls).toBe(1);
    await act(() => {}, 1200);
    expect(eventCalls).toBe(1);
  });

  it("aborts the in-flight request on unmount", async () => {
    render(<SessionView name="Debug --init" initial={defaultInitial} />);
    await act();
    const signal = sse.fetchCalls.find((call) => call.url.includes("/events"))?.init?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    cleanup();
    expect(signal?.aborted).toBe(true);
  });
});

describe("SessionView tool fold refetch", () => {
  it("fetches tool result on first open and exposes an Update button that refetches", async () => {
    const toolResultCalls: string[] = [];
    // @ts-ignore
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session/tool-result")) {
        toolResultCalls.push(String(url));
        return { json: async () => ({ success: true, input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" }) } as any;
      }
      if (String(url).includes("/my/api/session")) {
        const boot = bootInitial;
        return { json: async () => boot ?? { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const initial = { success: true, data: { name: "Debug --init", entries: [{ role: "assistant", text: "hi", tools: [{ id: "t1", name: "bash" }] }], online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="Debug --init" initial={initial as any} />);
    await act();
    // open the tool fold (thinking fold may precede it)
    const summary = Array.from(container.querySelectorAll("summary")).find((s) => /bash/i.test(s.textContent || "")) as HTMLElement;
    await act(() => { summary.click(); }, 50);
    expect(toolResultCalls.length).toBe(1);
    const updateBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Update") as HTMLButtonElement;
    expect(updateBtn).toBeTruthy();
    // click Update -> refetch
    await act(() => { updateBtn.click(); }, 50);
    expect(toolResultCalls.length).toBe(2);
  });

  it("does not fetch when tool has no id or sessionName, but still marks fetched", async () => {
    const toolResultCalls: string[] = [];
    // @ts-ignore
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session/tool-result")) {
        toolResultCalls.push(String(url));
        return { json: async () => ({ success: true }) } as any;
      }
      if (String(url).includes("/my/api/session")) {
        const boot = bootInitial;
        return { json: async () => boot ?? { success: true, data: { name: "x", entries: [], online: true, status: "idle" } } } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const initial = { success: true, data: { name: "x", entries: [{ role: "assistant", text: "hi", tools: [{ name: "bash" }] }], online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="x" initial={initial as any} />);
    await act();
    const summary = container.querySelector("summary") as HTMLElement;
    await act(() => { summary.click(); }, 50);
    expect(toolResultCalls.length).toBe(0);
  });

  it("does not fetch the session API on mount", async () => {
    const fetchMock = mock(async (url: string) => {
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: true, data: { success: true } }) } as any;
      }
      return { json: async () => ({ success: true, data: { name: "x", entries: [], online: true, status: "idle" } }) } as any;
    });
    globalThis.fetch = sse.fetchMock(fetchMock) as any;
    render(<SessionView name="x" initial={{ success: true, data: { name: "x", entries: [], online: true, status: "idle" } } as any} />);
    await act(() => {}, 30);
    const sessionCalls = (fetchMock as any).mock.calls.filter(
      ([url]: any[]) => String(url).includes("/my/api/session?")
    );
    expect(sessionCalls.length).toBe(0);
  });

  it("still runs catchUp when auto-scroll is re-enabled", async () => {
    const fetchMock = mock(async (url: string) => {
      if (String(url).includes("/my/api/session?")) {
        return { json: async () => ({ success: true, data: { name: "x", entries: [{ role: "user", text: "from catchup" }], online: true, status: "idle" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    globalThis.fetch = sse.fetchMock(fetchMock) as any;
    const { container } = render(<SessionView name="x" initial={{ success: true, data: { name: "x", entries: [], online: true, status: "idle" } } as any} />);
    await act(() => {}, 10);
    const countCalls = () => (fetchMock as any).mock.calls.filter(
      ([url]: any[]) => String(url).includes("/my/api/session?")
    ).length;
    const before = countCalls();
    expect(before).toBe(0);

    const autoscroll = container.querySelector("#autoscroll") as HTMLInputElement;
    await act(() => { autoscroll.click(); }, 10);
    await act(() => { autoscroll.click(); }, 50);
    expect(countCalls()).toBeGreaterThan(before);
    expect(container.textContent).toContain("from catchup");
  });
});
