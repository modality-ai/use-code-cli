import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, screen, act } from "reshow-unit";
import SessionView from "../SessionView.client";
import { forgetPeers } from "../project-sessions";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { defaultLayout } from "../../../../../lib/layout/default-layout";
import { injectBlockProps } from "../../../../../lib/layout/data";
import { sessionBlockProps } from "../session-block-props";

const defaultInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
let bootInitial: any = defaultInitial;
const sse = createSseTestSession();
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;

beforeEach(() => {
  forgetPeers();
  // The layout's blocks are lazy mods (React.lazy, cached after the first
  // resolve): warm them so the lazy boundary settles within act()'s wait.
  void import("../../../../../mods/composer.mod");
  void import("../../../../../mods/session-switcher.mod");
  void import("../../../../../mods/session-header.mod");
  void import("../../../../../mods/context-bar.mod");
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

const debugInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } };
const busyInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "busy" } };
const pageData = (initial: any) => ({
  success: true,
  data: { name: "alpha", sessionId: "s1", cwd: "/work/alpha", entries: [], online: true, status: "idle", ...initial },
});
/** The layout the page serves: the default one with this page's block props. */
const servedLayout = (initial: any): any =>
  injectBlockProps(defaultLayout, {
    ...sessionBlockProps("alpha", pageData(initial), initial?.peers),
    // As the page serves it: the composer lives in the fixed bar, so the
    // layout's block is a marker and must not draw a second input.
    composer: { pinned: true },
  });

describe("SessionView client", () => {
  it("renders the chat input and send button", async () => {
    render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
    await act();
    expect(screen().getByPlaceholderText(/Send a message/i)).toBeTruthy();
    const btn = (document as any).querySelector("#chat-send");
    expect(btn).toBeTruthy();
  });

  it("shows sent status after clicking send", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    // The status row is error-only now: "sent" shows through the entry state.
    expect(container.textContent).toContain("hello");
    expect(container.querySelector("#chat-status")).toBeNull();
  });

  const headerFor = async (data: Record<string, unknown>) => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, ...data } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    return container.querySelector("#session-state")?.textContent ?? "";
  };

  it("shows an idle status in the header", async () => {
    expect(await headerFor({ status: "idle" })).toBe("💤 idle · 🟢 online");
  });

  it("shows a busy status in the header", async () => {
    expect(await headerFor({ status: "busy" })).toBe("💻 busy · 🟢 online");
  });

  it("shows a waiting status with its reason in the header", async () => {
    expect(await headerFor({ status: "waiting", waitingFor: "permission prompt" })).toBe(
      "✋ waiting — Waiting for approval in the terminal · 🟢 online",
    );
  });

  it("names an unknown waiting reason generically and keeps its raw words", async () => {
    expect(await headerFor({ status: "waiting", waitingFor: "AskUserQuestion" })).toBe(
      "✋ waiting — Waiting for you · AskUserQuestion · 🟢 online",
    );
  });

  it("still says offline clearly in the header", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: false, status: "offline" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const text = container.querySelector("#session-state")?.textContent ?? "";
    expect(text).toContain("offline");
    expect(text).not.toContain("online ·");
  });

  it("keeps the frozen caution for a stopped session on load, with no resume control", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-send")).toBeTruthy();
    expect(container.querySelector("#chat-resume")).toBeNull();
    expect(container.querySelector("#turn-frozen")?.textContent).toContain("your next message wakes it");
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
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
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

  it("marks a truncated (aborted) step so the partial text is not read as complete", async () => {
    const initial = {
      success: true,
      data: {
        name: "alpha",
        entries: [{ role: "assistant", text: "1. **Ancient ciphers** Crypto", truncated: true }],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();

    const marker = container.querySelector('[data-truncated="true"]') as HTMLElement | null;
    expect(marker).toBeTruthy();
    expect(marker!.textContent).toContain("the rest of this turn was not generated");
  });

  it("does not mark a complete answer", async () => {
    const initial = {
      success: true,
      data: {
        name: "alpha",
        entries: [{ role: "assistant", text: "done" }],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();

    expect(container.querySelector('[data-truncated="true"]')).toBeNull();
  });
});

describe("SessionView optimistic updates", () => {
  it("submit shows optimistic entry immediately and clears input", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    expect(state()).toContain("online");
  });

  it("clears reconnecting on a meta refresh when SSE never reconnects", async () => {
    (globalThis as any).fetch = sse.fetchMock(async () => ({ json: async () => ({ success: true, data: { entries: [], online: true, status: "idle" } }) }));
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
    await act();
    const state = () => container.querySelector("#session-state")?.textContent ?? "";
    await act(() => { sse.current().fail(); }, 10);
    expect(state()).toContain("reconnecting");

    // Toggle auto-scroll off/on to trigger catchUp; SSE sends no snapshot.
    const autoscroll = container.querySelector("#autoscroll") as HTMLInputElement;
    await act(() => { autoscroll.click(); }, 10);
    await act(() => { autoscroll.click(); }, 50);
    expect(state()).not.toContain("reconnecting");
    expect(state()).toContain("online");
  });

  it("POST success keeps optimistic until server batch contains the content", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} layout={servedLayout(debugInitial)} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={busyInitial as any} layout={servedLayout(busyInitial)} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hi";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); }, 50);
    expect(input.value).toBe("");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
  });
});

describe("switcher strip in layout mode (V3)", () => {
  const peers = [
    { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "idle", online: true, updatedAt: 1 },
    { name: "beta", sessionId: "s2", cwd: "/work/alpha", status: "busy", online: true, updatedAt: 2 },
  ];
  const page = (initial: any) => ({
    success: true,
    data: { name: "alpha", sessionId: "s1", cwd: "/work/alpha", entries: [], online: true, status: "idle", ...initial },
  });
  it("renders the real chips, not the placeholder, when peers exist", async () => {
    const { container } = render(<SessionView name="alpha" initial={page({ peers, projectSize: 2 })} layout={servedLayout({ peers, projectSize: 2 })} />);
    await act();
    expect(container.querySelector("[data-switcher-placeholder]")).toBeNull();
    const strip = container.querySelector("[data-switcher-strip]");
    expect(strip).toBeTruthy();
    expect(strip!.textContent ?? "").toContain("beta");
  });

  it("keeps the placeholder while there is genuinely no listing", async () => {
    // The page stream sends no peers at all (an older server).
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session")) {
        return { json: async () => ({ success: true, data: { name: "alpha", entries: [], online: true, status: "idle" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionView name="alpha" initial={page({ projectSize: 2 })} layout={servedLayout({ projectSize: 2 })} />);
    await act();
    expect(container.querySelector("[data-switcher-placeholder]")).toBeTruthy();
    expect(container.querySelector("[data-switcher-strip]")).toBeNull();
  });

  it("the placeholder resolves as soon as the listing arrives", async () => {
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      if (String(url).includes("/my/api/session")) {
        return { json: async () => ({ success: true, data: { name: "alpha", entries: [], online: true, status: "idle" } }) } as any;
      }
      return { json: async () => ({}) } as any;
    });
    const { container } = render(<SessionView name="alpha" initial={page({ projectSize: 2 })} layout={servedLayout({ projectSize: 2 })} />);
    await act();
    expect(container.querySelector("[data-switcher-placeholder]")).toBeTruthy();
    // The stream's peers push (the one listing) lands: no reload, no refetch.
    await act(() => {
      sse.current().push({ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", peers } });
    }, 10);
    expect(container.querySelector("[data-switcher-placeholder]")).toBeNull();
    expect(container.querySelector("[data-switcher-strip]")).toBeTruthy();
  });

  it("mode renders the same chips", async () => {
    const { container } = render(<SessionView name="alpha" initial={page({ peers, projectSize: 2 })} layout={servedLayout(page({ peers, projectSize: 2 }))} />);
    await act();
    expect(container.querySelector("[data-switcher-placeholder]")).toBeNull();
    expect(container.querySelector("[data-switcher-strip]")).toBeTruthy();
  });
});

describe("interrupt control placement (V2)", () => {
  const busy = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "busy" } } as any;

  it("layout mode keeps #chat-interrupt out of the scrolling transcript", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={busy} layout={servedLayout(busy)} />);
    await act();
    const btn = container.querySelector("#chat-interrupt");
    expect(btn).toBeTruthy();
    // The transcript blocks scroll in layout mode; the control must not be
    // inside any of them.
    for (const scroller of Array.from(container.querySelectorAll(".overflow-y-auto, #message-window"))) {
      expect(scroller.contains(btn as Node)).toBe(false);
    }
  });

  it("renders exactly one #chat-interrupt in layout mode and one in mode", async () => {
    const layout = render(<SessionView name="Debug --init" initial={busy} layout={servedLayout(busy)} />);
    await act();
    expect(layout.container.querySelectorAll("#chat-interrupt")).toHaveLength(1);
    cleanup();
    const legacy = render(<SessionView name="Debug --init" initial={busy} layout={servedLayout({busy})} />);
    await act();
    expect(legacy.container.querySelectorAll("#chat-interrupt")).toHaveLength(1);
    cleanup();
  });

  it("keeps the interrupt handler and the waiting label", async () => {
    let asked = "";
    globalThis.fetch = sse.fetchMock(async (url: string) => {
      asked += String(url) + " ";
      if (String(url).includes("/my/api/session/interrupt")) {
        return { json: async () => ({ success: true, data: { success: true, idle: true, confirmed: true } }) } as any;
      }
      if (String(url).includes("/my/api/talk")) {
        return { json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
      }
      return { json: async () => busy } as any;
    }) as any;
    const { container } = render(
      <SessionView
        name="Debug --init"
        initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "waiting", waitingFor: "permission" } } as any}
      />
    );
    await act();
    const btn = container.querySelector("#chat-interrupt") as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.textContent ?? "").toContain("Interrupt anyway");
    expect(btn.getAttribute("aria-label") ?? "").toContain("Interrupt anyway");
    await act(() => { btn.click(); }, 50);
    expect(asked).toContain("interrupt");
  });
});

describe("SessionView SSE transport", () => {
  it("reconnects after a stream failure", async () => {
    const { container } = render(<SessionView name="Debug --init" initial={defaultInitial} layout={servedLayout({defaultInitial})} />);
    await act();
    // Every page also opens the layout stream now, so count the session's.
    const sessionStreams = () =>
      sse.fetchCalls.filter((c: any) => String(c.url).includes("/my/api/session/events"));
    expect(sessionStreams()).toHaveLength(1);
    sse.current().fail();
    await act(() => {}, 1400);
    expect(sse.streams.length).toBeGreaterThan(1);
    expect(container.querySelector("#session-state")?.textContent ?? "").toContain("reconnecting");
  });

  it("stops without reconnecting on HTTP 204", async () => {
    let eventCalls = 0;
    globalThis.fetch = mock(async (url: string) => {
      // Only the session stream: the layout stream (which every page opens
      // now) is not what this test is about.
      if (String(url).includes("/my/api/session/events")) {
        eventCalls++;
        return new Response(null, { status: 204 });
      }
      return { json: async () => defaultInitial } as any;
    }) as unknown as typeof fetch;
    render(<SessionView name="Debug --init" initial={defaultInitial} layout={servedLayout({defaultInitial})} />);
    await act();
    expect(eventCalls).toBe(1);
    await act(() => {}, 1200);
    expect(eventCalls).toBe(1);
  });

  it("aborts the in-flight request on unmount", async () => {
    render(<SessionView name="Debug --init" initial={defaultInitial} layout={servedLayout({defaultInitial})} />);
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
    const { container } = render(<SessionView name="Debug --init" initial={initial as any} layout={servedLayout(initial)} />);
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
    const { container } = render(<SessionView name="x" initial={initial as any} layout={servedLayout(initial)} />);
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

  it("shows the running indicator in the transcript while busy", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const running = container.querySelector("#chat-running");
    expect(running).not.toBeNull();
    expect(running?.textContent).toContain("Running");
    // Not duplicated in the input status row.
    expect(container.querySelector("#chat-status #chat-running")).toBeNull();
  });

  it("puts Interrupt in the same row, after the running indicator, in the chat window", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const row = container.querySelector("[data-running-row]") as HTMLElement;
    expect(row).not.toBeNull();
    const running = row.querySelector("#chat-running") as HTMLElement;
    const interruptBtn = row.querySelector("#chat-interrupt") as HTMLButtonElement;
    expect(running).not.toBeNull();
    expect(interruptBtn).not.toBeNull();
    // DOM order: the indicator comes first, Interrupt right after it.
    expect(running.compareDocumentPosition(interruptBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(interruptBtn.getAttribute("aria-label")).toBe("Interrupt: stop the running turn (the session keeps running)");
    // The chat window, not the bottom controls: the row follows the last
    // entry and sits in the message window (the bar is a fixed overlay,
    // so its DOM position says nothing about where the row is drawn).
    const bar = container.querySelector('[role="region"][aria-label="Session controls"]') as HTMLElement;
    expect(bar.contains(row)).toBe(false);
    // The row is the transcript block's tail: same column as the message
    // window, drawn right after it (the bar is a fixed overlay, so its DOM
    // position says nothing about where the row is drawn).
    const win = container.querySelector("#message-window") as HTMLElement;
    expect(win.parentElement!.contains(row)).toBe(true);
    expect(win.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const lastEntry = container.querySelector(".entry[data-entry-key]") as HTMLElement;
    expect(lastEntry.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Transcript styling, not the bottom-bar button row.
    expect(running.className).toContain("entry");
    expect(running.className).toContain("text-xs");
    // It is not inside the input's status row either.
    expect(container.querySelector("#chat-status #chat-interrupt")).toBeNull();
  });

  it("offers Interrupt anyway while waiting, next to the indicator that explains the wait", async () => {
    // A waiting session has a live turn (parked on a permission prompt), so the
    // control belongs here. It is deliberately labelled "anyway": pausing is not
    // how the prompt gets answered, which is what the wording has always said -
    // the button just never rendered in the one state those words describe.
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "waiting", waitingFor: "permission prompt" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-running")).not.toBeNull();
    const interruptBtn = container.querySelector("#chat-interrupt") as HTMLButtonElement;
    expect(interruptBtn).not.toBeNull();
    expect(interruptBtn.textContent).toContain("Interrupt anyway");
    expect(interruptBtn.getAttribute("aria-label")).toContain("interrupting is not the way to answer it");
    expect(interruptBtn.disabled).toBe(false);
  });

  it("offers no Interrupt when idle", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    expect(container.querySelector("[data-running-row]")).toBeNull();
  });

  it("hides the running indicator when idle", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-running")).toBeNull();
  });

  it("shows the running indicator while waiting with the reason", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "waiting", waitingFor: "permission prompt" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const running = container.querySelector("#chat-running");
    // A permission prompt is answered in the terminal, not in this UI.
    expect(running?.textContent).toContain("Waiting for approval in the terminal");
    expect(running?.textContent).toContain("permission prompt");
  });

  it("shows the indicator even when the transcript is empty", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.textContent).toContain("Loading session transcript...");
    expect(container.querySelector("#chat-running")).not.toBeNull();
  });

  it("keeps the running indicator mounted when an optimistic entry reconciles", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-running")).not.toBeNull();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [{ role: "user", text: "hi" }], online: true, status: "busy" } });
    }, 10);
    expect(container.querySelector("#chat-running")).not.toBeNull();
  });

  it("drops the running indicator when a busy session becomes idle", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    expect(container.querySelector("#chat-running")).not.toBeNull();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
    }, 10);
    expect(container.querySelector("#chat-running")).toBeNull();
  });

  const ID = "123e4567-e89b-42d3-a456-426614174000";
  const PROJECT = "/repo/use-code-cli";

  // `stopped` is NOT carried on SSE pushes (src/web/my/api/session/events/route.ts
  // payload data omits it), so the frozen flag keeps its own state; the badge
  // derives from meta. These tests pin the resulting behavior.
  it("SIGSTOP-style push (status idle) shows the idle badge and never a Resume", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    // An idle session has no turn to stop, so no control is offered - and there
    // is no Resume anywhere in this UI any more.
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
    }, 10);
    expect(container.querySelector("#session-state")?.textContent).toContain("idle");
    expect(container.textContent).not.toContain("Resume");
  });

  it("a busy push offers Interrupt, never Resume", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "busy" } });
    }, 10);
    expect(container.querySelector("#session-state")?.textContent).toContain("busy");
    expect(container.querySelector("#chat-interrupt")?.textContent).toContain("Interrupt");
    expect(container.textContent).not.toContain("Resume");
  });

  // Interrupt stops the running turn, not the process: the input stays usable and
  // the next message continues the session.
  const mockInterrupt = (interruptResponse: any, statusAfter?: string) => {
    const calls: Array<{ url: string; body: any }> = [];
    globalThis.fetch = sse.fetchMock(async (url: string, init?: any) => {
      const u = String(url);
      if (u.includes("/my/api/session/interrupt")) {
        calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : null });
        return { ok: true, json: async () => interruptResponse } as any;
      }
      if (u.includes("/my/api/talk")) {
        calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : null });
        return { ok: true, json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
      }
      if (u.includes("/my/api/session")) {
        return { ok: true, json: async () => ({ success: true, data: { online: true, status: statusAfter ?? "busy" } }) } as any;
      }
      return { ok: true, json: async () => ({}) } as any;
    });
    return calls;
  };

  it("after a stopped turn with an idle status the row says turn stopped, not Running", async () => {
    mockInterrupt({ success: true, turnStopped: true, idle: false, via: "terminal" }, "idle");
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    // The post-interrupt status refresh says idle, so the row must not claim a run.
    const indicator = container.querySelector("#chat-running") as HTMLElement;
    expect(indicator).not.toBeNull();
    expect(indicator.getAttribute("role")).toBe("status");
    expect(indicator.textContent).toContain("turn stopped");
    expect(indicator.textContent).not.toContain("Running");
    expect(indicator.textContent).not.toContain("elapsed");
    expect(indicator.querySelector(".chat-running-dot")).toBeNull();
    // The existing marker/hint semantics are untouched.
    expect(container.querySelector("#turn-stopped")?.textContent).toContain("send a message to start a new turn");
  });

  it("does not present an unconfirmed \"now\" abort as a stopped turn", async () => {
    // The "now" path aborts by message and then watches for idle. When that
    // watch times out the server reports confirmed:false, and the UI must say
    // what was actually done instead of claiming the turn stopped.
    mockInterrupt(
      { success: true, turnStopped: true, idle: false, via: "now", confirmed: false },
      "idle",
    );
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const marker = container.querySelector("#turn-stopped") as HTMLElement;
    expect(marker.textContent).toContain("not confirmed");
    expect(marker.textContent).toContain("may still be working");
    expect(marker.textContent).not.toContain("turn stopped ·");
  });

  it("never offers Resume after an ordinary Interrupt, and says what it discarded", async () => {
    // The point of it: Interrupt ends the agent loop the way Escape does
    // in claude-code-cli. Nothing is held, so there is nothing to resume - the
    // user's next message is simply the next turn. The discarded count is their
    // own typed-ahead messages, so it is named rather than dropped in silence.
    const calls = mockInterrupt(
      { success: true, turnStopped: true, idle: false, via: "terminal", discarded: 2 },
      "idle",
    );
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    // The session is idle with nothing gated, so there is no control here at
    // all - least of all a Resume. The old behaviour left one behind on every
    // interrupt, and pressing it was the only way to get a message delivered.
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    expect(container.querySelector("#queue-held")).toBeNull();
    expect(container.querySelector("#turn-frozen")).toBeNull();
    expect(container.textContent).not.toContain("Resume");
    const marker = container.querySelector("#turn-stopped");
    expect(marker?.textContent).toContain("discarded 2 queued messages");
    expect(marker?.textContent).toContain("send a message to start a new turn");
    // Nothing was resumed, because nothing was held.
    expect(calls.filter((c) => c.url.includes("/resume"))).toHaveLength(0);
    // Input stays usable: the next message is the new turn.
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("keeps saying turn stopped when the stop is not in doubt", async () => {
    // confirmed is null for every path but "now": those stops are certain.
    mockInterrupt(
      { success: true, turnStopped: true, idle: false, via: "terminal", confirmed: null },
      "idle",
    );
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const marker = container.querySelector("#turn-stopped") as HTMLElement;
    expect(marker.textContent).toContain("turn stopped");
    expect(marker.textContent).not.toContain("not confirmed");
  });

  it("a waiting status after a stop supersedes the stopped turn", async () => {
    // Existing rule: a session that becomes busy/waiting again is no longer a
    // stopped turn. The row explains the wait (never "Running") and the marker
    // goes away, so the stopped phase applies only while the status is idle.
    mockInterrupt({ success: true, turnStopped: true, idle: false, via: "terminal" }, "idle");
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    expect(container.querySelector("#chat-running")?.textContent).toContain("turn stopped");
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "waiting", waitingFor: "permission prompt" } });
    }, 10);
    const indicator = container.querySelector("#chat-running") as HTMLElement;
    expect(indicator.textContent).toContain("Waiting for approval in the terminal");
    expect(indicator.textContent).not.toContain("Running");
    expect(container.querySelector("#turn-stopped")).toBeNull();
  });

  it("Interrupt stops the turn (not the process) and keeps the input enabled", async () => {
    const calls = mockInterrupt({ success: true, turnStopped: true, via: "terminal" });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    // One mode only: the route interrupts. There is no `turn` flag to pick a
    // freeze with any more, and nothing ever calls a resume.
    expect(calls.find((c) => c.url.includes("/interrupt"))?.body).toEqual({ name: "alpha" });
    expect(calls.find((c) => c.url.includes("/resume"))).toBeUndefined();
    // Input still works: enabled, and a message can be typed.
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    expect((container.querySelector("#chat-send") as HTMLButtonElement).disabled).toBe(false);
    // The row says what really happened: the session is still running.
    const marker = container.querySelector("#turn-stopped");
    expect(marker?.textContent).toContain("turn stopped");
    expect(marker?.textContent).toContain("send a message to start a new turn");
    expect(container.textContent).not.toContain("process frozen");
    // A confirmed stop has nothing to retry: the label points at the next
    // message, not at another press.
    expect(container.querySelector("#chat-interrupt")?.getAttribute("aria-label")).toContain(
      "The turn was stopped",
    );
  });

  // A stop that did not take must be retryable. A lone Escape on an idle
  // session can exit the TUI, but that guard lives server-side (stopTurn
  // re-reads the live status and sends nothing when idle), so the client may
  // send the request again.
  it("Interrupt can be pressed again to retry a stop that did not take", async () => {
    const calls = mockInterrupt({ success: true, turnStopped: true, idle: false, via: "now", confirmed: false });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    const interruptBtn = () => container.querySelector("#chat-interrupt") as HTMLButtonElement;
    await act(() => { interruptBtn().click(); }, 50);
    expect(calls.filter((c) => c.url.includes("/interrupt"))).toHaveLength(1);
    expect(interruptBtn().disabled).toBe(false);
    expect(interruptBtn().getAttribute("aria-label")).toContain("Interrupt again");
    await act(() => { interruptBtn().click(); }, 50);
    expect(calls.filter((c) => c.url.includes("/interrupt"))).toHaveLength(2);
  });

  it("submitting after Interrupt sends the message and continues the turn", async () => {
    const calls = mockInterrupt({ success: true, turnStopped: true, via: "terminal" });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "keep going with this";
    await act(() => { (container.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    const talk = calls.find((c) => c.url.includes("/my/api/talk"));
    expect(talk?.body).toEqual({ name: "alpha", message: "keep going with this" });
    // No silent resume round-trip: the message itself continues the session.
    expect(calls.find((c) => c.url.includes("/resume"))).toBeUndefined();
    // The stopped marker is cleared by the submit.
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(container.textContent).toContain("keep going with this");
  });

  it("says the process is frozen and that the next message wakes it", async () => {
    mockInterrupt({ success: true, frozen: true, turnStopped: true, via: "sigstop", discarded: 0 });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const frozen = container.querySelector("#turn-frozen");
    expect(frozen?.textContent).toContain("frozen");
    // Nothing thaws it but the next message, and the frozen turn comes back with
    // it - the part the user has to know before they send.
    expect(frozen?.textContent).toContain("your next message wakes it");
    expect(frozen?.textContent).toContain("frozen turn continues");
    // Never "turn stopped" as well: a frozen turn was suspended mid-flight, so
    // "send a message to start a new turn" would contradict the line above.
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(frozen?.textContent).not.toContain("Resume");
    expect(container.textContent).not.toContain("Resume");
    // The input stays usable: sending is the action, not resuming.
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("shows the real state when the turn could not be stopped", async () => {
    mockInterrupt({
      success: false,
      error: "this session has no use-code-cli terminal to send Escape to, and its messaging socket does not serve interrupt frames",
    });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} layout={servedLayout(busy)} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    // No fake success: no "turn stopped" marker, no frozen state, Interrupt stays offered.
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(container.querySelector("#chat-interrupt")?.textContent).toContain("Interrupt");
    expect(container.querySelector("#chat-interrupt")?.textContent).not.toContain("Resume");
    const err = container.querySelector("#interrupt-error");
    expect(err?.textContent).toContain("Could not stop the turn");
    expect(err?.textContent).toContain("does not serve interrupt frames");
    // The input was usable throughout.
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

});

describe("SessionView with the text-stripped server payload", () => {
  it("renders html-only and text-only entries and still reconciles an optimistic send", async () => {
    const { stripRedundantText } = await import("../session-data");
    // What /my/api/session and the SSE route now send for these entries.
    const serverEntries = (extra: any[] = []) => {
      const entries = [
        { role: "assistant", text: "**bold** reply", html: "<p><strong>bold</strong> reply</p>" },
        { role: "assistant", text: "plain text only" },
        ...extra,
      ];
      stripRedundantText(entries);
      return entries;
    };
    expect(serverEntries().map((e: any) => "text" in e)).toEqual([false, true]);

    const initial = { success: true, data: { name: "alpha", entries: serverEntries(), online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const bodies = [...container.querySelectorAll(".entry-body")].map((el: any) => el.innerHTML);
    expect(bodies).toEqual(["<p><strong>bold</strong> reply</p>", "plain text only"]);

    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    await act(() => { (container.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();

    // The persisted user entry carries both text and html; text survives the strip.
    const userEntry = { role: "user", text: "hello", html: "<p>hello</p>" };
    const pushed = serverEntries([userEntry]);
    expect(pushed[2]).toEqual(userEntry);
    await act(() => {
      sse.current().push({ success: true, data: { name: "alpha", entries: pushed, online: true, status: "idle" } });
    }, 10);
    expect(container.querySelector("[data-optimistic]")).toBeNull();
  });
});

describe("SessionView SSR transcript tail", () => {
  const TOTAL = 120;
  const TAIL = 50;
  const full = Array.from({ length: TOTAL }, (_, id) => ({ id, role: "user", text: `msg-${id}` }));
  const tail = full.slice(-TAIL);
  const pushSnapshot = (entries: any[]) =>
    sse.current().push({ success: true, data: { name: "alpha", entries, online: true, status: "idle" } });
  const rowFor = (c: HTMLElement, text: string) =>
    Array.from(c.querySelectorAll(".entry")).find((el) => el.textContent?.includes(text) && !el.textContent?.includes(text + "0"));
  const mountTail = async () => {
    const initial = { success: true, data: { name: "alpha", entries: tail, online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    return r.container as HTMLElement;
  };

  it("renders the SSR tail immediately, with no loading placeholder", async () => {
    const c = await mountTail();
    expect(c.textContent).not.toContain("Loading session transcript...");
    expect(c.querySelectorAll(".entry")).toHaveLength(TAIL);
    expect(c.textContent).toContain(`msg-${TOTAL - 1}`);
    expect(c.textContent).not.toContain(`msg-${TOTAL - TAIL - 1}`);
  });

  it("the SSE snapshot fills in older entries with no duplicates", async () => {
    const c = await mountTail();
    await act(() => { pushSnapshot(full); }, 10);
    const rows = () => Array.from(c.querySelectorAll(".entry[data-role]")).map((el) => el.textContent?.match(/msg-\d+/)?.[0]);
    // Windowed: the newest RENDER_WINDOW (100) of the 120 mount, in order.
    expect(rows()).toEqual(full.slice(-100).map((e) => e.text));
    expect(new Set(rows()).size).toBe(100);
    // The rest mounts on demand, still with no duplicates.
    await act(() => { (c.querySelector("[data-show-earlier]") as HTMLButtonElement).click(); }, 10);
    expect(rows()).toEqual(full.map((e) => e.text));
    expect(new Set(rows()).size).toBe(TOTAL);
  });

  it("keeps each SSR row's DOM node across the snapshot (keyed by entry id)", async () => {
    const c = await mountTail();
    const newestBefore = rowFor(c, `msg-${TOTAL - 1}`);
    const oldestTailBefore = rowFor(c, `msg-${TOTAL - TAIL}`);
    expect(newestBefore).toBeTruthy();
    await act(() => { pushSnapshot(full); }, 10);
    // Index keys would reuse these nodes for msg-49/msg-0 and remount the tail rows.
    expect(rowFor(c, `msg-${TOTAL - 1}`)).toBe(newestBefore);
    expect(rowFor(c, `msg-${TOTAL - TAIL}`)).toBe(oldestTailBefore);
  });

  it("a send during the tail-only window is not evicted by an older identical message", async () => {
    const older = full.map((e) => (e.id === 10 ? { ...e, text: "continue" } : e));
    const c = await mountTail();
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "continue";
    await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    // Full transcript arrives: its old "continue" (id 10) predates the send.
    await act(() => { pushSnapshot(older); }, 10);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    // The real echo (a newer id) does reconcile it.
    await act(() => { pushSnapshot([...older, { id: TOTAL, role: "user", text: "continue" }]); }, 10);
    expect(c.querySelector("[data-optimistic]")).toBeNull();
  });

  it("baseId guard: an old identical message beyond the tail's index range is ignored", async () => {
    // id 60 sits at index 60 >= baseCount 50, so an index-only guard would match it.
    const older = full.map((e) => (e.id === 60 ? { ...e, text: "again" } : e));
    const c = await mountTail();
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "again";
    await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    await act(() => { pushSnapshot(older); }, 10);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
  });
});

describe("SessionView windowed rendering", () => {
  // The deferred scroll landing is a 300ms setTimeout: fake the timers so
  // tests advance past it deterministically instead of sleeping for real.
  // Every act() here is the async form (under fake timers the bare act()
  // wait, a real setTimeout, never resolves); inside it, advanceTimersByTime
  // fires the landing and the microtask flush applies it.
  beforeEach(() => { jest["useFakeTimers"](); });
  afterEach(() => { jest["useRealTimers"](); });
  const advance = async (ms: number) => { jest.advanceTimersByTime(ms); };

  const TOTAL = 921;
  const full = Array.from({ length: TOTAL }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));
  const tail = full.slice(-50);
  const rows = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>(".entry[data-role]"));
  const textOf = (el: Element) => el.textContent?.match(/msg-\d+/)?.[0];
  const snapshot = (entries: any[]) =>
    sse.current().push({ success: true, data: { name: "alpha", entries, online: true, status: "idle" } });
  const mount921 = async () => {
    const initial = { success: true, data: { name: "alpha", entries: tail, online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act(async () => {});
    await act(async () => { snapshot(full); await advance(10); });
    return r.container as HTMLElement;
  };

  // Simulated layout: every row is 40px tall in DOM order, the page scrolls.
  let scrollY = 0;
  let restore: (() => void) | null = null;
  const fakeLayout = () => {
    const proto = (globalThis as any).window.HTMLElement.prototype;
    const origRect = proto.getBoundingClientRect;
    const win = (globalThis as any).window;
    const origScrollBy = win.scrollBy;
    const origScrollTo = win.scrollTo;
    const desc = Object.getOwnPropertyDescriptor(win, "scrollY");
    scrollY = 0;
    Object.defineProperty(win, "scrollY", { configurable: true, get: () => scrollY });
    win.scrollBy = (_x: number, y: number) => { scrollY += y; };
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const all = Array.from(document.querySelectorAll(".entry[data-role]"));
      const top = all.indexOf(this) * 40 - scrollY;
      return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON() {} };
    };
    restore = () => {
      proto.getBoundingClientRect = origRect;
      win.scrollBy = origScrollBy;
      win.scrollTo = origScrollTo;
      if (desc) Object.defineProperty(win, "scrollY", desc);
      else delete win.scrollY;
    };
  };
  afterEach(() => { restore?.(); restore = null; });

  it("with a 921-entry snapshot mounts at most 100 rows, newest at the bottom", async () => {
    const c = await mount921();
    const r = rows(c);
    expect(r.length).toBeLessThanOrEqual(100);
    expect(r).toHaveLength(100);
    expect(textOf(r[0]!)).toBe("msg-821");
    expect(textOf(r.at(-1)!)).toBe("msg-920");
    const btn = c.querySelector("[data-show-earlier]")!;
    expect(btn.textContent).toBe("Show earlier messages (821)");
    expect(btn.tagName).toBe("BUTTON");
  });

  it("'Show earlier' mounts the next batch and keeps the first visible row's viewport offset", async () => {
    const c = await mount921();
    fakeLayout();
    const first = rows(c)[0]!;
    const before = first.getBoundingClientRect().top;
    await act(async () => { (c.querySelector("[data-show-earlier]") as HTMLButtonElement).click(); await advance(10); });
    expect(rows(c)).toHaveLength(200);
    expect(textOf(rows(c)[0]!)).toBe("msg-721");
    // Same DOM node (no remount) and the same viewport offset within a few px.
    const again = c.querySelector('[data-entry-key="id-821"]') as HTMLElement;
    expect(again).toBe(first);
    expect(Math.abs(again.getBoundingClientRect().top - before)).toBeLessThanOrEqual(2);
    expect(c.querySelector("[data-show-earlier]")!.textContent).toBe("Show earlier messages (721)");
  });

  it("the button reaches the start; then it disappears", async () => {
    const c = await mount921();
    for (let i = 0; i < 9; i++) {
      const b = c.querySelector("[data-show-earlier]") as HTMLButtonElement | null;
      if (!b) break;
      await act(async () => { b.click(); await advance(5); });
    }
    expect(rows(c)).toHaveLength(TOTAL);
    expect(textOf(rows(c)[0]!)).toBe("msg-0");
    expect(c.querySelector("[data-show-earlier]")).toBeNull();
  });

  it("the top sentinel loads earlier only after real user input", async () => {
    const win = (globalThis as any).window;
    const orig = (globalThis as any).IntersectionObserver;
    const observers: { cb: (r: any[]) => void; el?: Element }[] = [];
    (globalThis as any).IntersectionObserver = win.IntersectionObserver = class {
      cb: (r: any[]) => void;
      constructor(cb: (r: any[]) => void) { this.cb = cb; observers.push(this as any); }
      observe(el: Element) { (this as any).el = el; }
      disconnect() {}
    };
    try {
      const c = await mount921();
      const fire = () => observers.at(-1)!.cb([{ isIntersecting: true, target: observers.at(-1)!.el }]);
      expect(observers.at(-1)?.el?.hasAttribute("data-earlier-sentinel")).toBe(true);
      // First paint: sentinel briefly visible before autoscroll, no input yet.
      await act(async () => { fire(); await advance(5); });
      expect(rows(c)).toHaveLength(100);
      await act(async () => { win.dispatchEvent(new win.Event("wheel")); await advance(5); });
      await act(async () => { fire(); await advance(5); });
      expect(rows(c)).toHaveLength(200);
    } finally {
      (globalThis as any).IntersectionObserver = win.IntersectionObserver = orig;
    }
  });

  it("live appends still render at the bottom, grow the window, and autoscroll", async () => {
    const c = await mount921();
    const win = (globalThis as any).window;
    const calls: any[] = [];
    const origScrollTo = win.scrollTo;
    win.scrollTo = (arg: any) => { calls.push(arg); };
    try {
      await act(async () => {
        sse.current().push({
          success: true,
          append: true,
          appended: [{ id: TOTAL, role: "assistant", text: `msg-${TOTAL}` }],
          data: { name: "alpha", online: true, status: "idle" },
        });
        // The landing is deferred 300ms after growth so the bottom bar's
        // padding has settled: fire that timer instead of sleeping for it.
        await advance(350);
      });
      const r = rows(c);
      expect(r).toHaveLength(101); // window grew: msg-821 is still mounted
      expect(textOf(r[0]!)).toBe("msg-821");
      expect(textOf(r.at(-1)!)).toBe(`msg-${TOTAL}`);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.at(-1)).toHaveProperty("top");
    } finally {
      win.scrollTo = origScrollTo;
    }
  });

  it("the context bar pairs mounted rows with the mounted slice (not the full list)", async () => {
    const c = await mount921();
    // No layout in the test DOM: every row counts as scrolled past, so the
    // bar picks the LAST mounted user row. With full-list indexing it would
    // be entries[99] (msg-98), not the newest user message (msg-920).
    await act(async () => { (globalThis as any).window.dispatchEvent(new (globalThis as any).window.Event("scroll")); await advance(30); });
    const label = c.querySelector('[aria-label^="Pinned message"]')?.getAttribute("aria-label") ?? "";
    expect(label).toContain("msg-920");
    expect(label).not.toContain("msg-98");
  });
});

describe("SessionView row keys across snapshot + live appends", () => {
  const snap = Array.from({ length: 30 }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));
  const push = (payload: any) => sse.current().push(payload);
  const transcriptRows = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>(".entry[data-role]")).filter((el) => !el.hasAttribute("data-optimistic"));

  it("every mounted transcript row has a unique data-entry-key after appends", async () => {
    const initial = { success: true, data: { name: "alpha", entries: snap.slice(-10), online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const c = container as HTMLElement;
    await act(() => { push({ success: true, data: { name: "alpha", entries: snap, online: true, status: "busy" } }); }, 10);
    for (let n = 30; n < 34; n++) {
      await act(() => {
        push({ success: true, append: true, appended: [{ id: n, role: n % 2 ? "assistant" : "user", text: `msg-${n}` }], data: { name: "alpha", online: true, status: "busy" } });
      }, 5);
    }
    const rows = transcriptRows(c);
    expect(rows).toHaveLength(34);
    const keys = rows.map((r) => r.getAttribute("data-entry-key"));
    expect(keys.every((k) => !!k)).toBe(true);
    expect(new Set(keys).size).toBe(34);
    expect(keys.slice(-4)).toEqual(["id-30", "id-31", "id-32", "id-33"]);
    // The busy indicator borrows .entry for CSS only: it is not a transcript row.
    const running = c.querySelector("#chat-running")!;
    expect(running).not.toBeNull();
    expect(running.hasAttribute("data-entry-key")).toBe(false);
    expect(c.querySelectorAll(".entry[data-entry-key]")).toHaveLength(34);
  });

  it("an id-less appended entry still gets a stable fallback key", async () => {
    const initial = { success: true, data: { name: "alpha", entries: snap, online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    await act(() => {
      push({ success: true, append: true, appended: [{ role: "assistant", text: "no-id" }], data: { name: "alpha", online: true, status: "idle" } });
    }, 10);
    const last = Array.from((container as HTMLElement).querySelectorAll(".entry[data-entry-key]")).at(-1)!;
    expect(last.textContent).toContain("no-id");
    expect(last.getAttribute("data-entry-key")).toBe("i-30");
  });

  it("the context bar ignores optimistic and indicator rows (they share .entry)", async () => {
    const initial = { success: true, data: { name: "alpha", entries: snap, online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    const c = container as HTMLElement;
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "pending one";
    await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    // A live append while the send is pending refreshes updateBar's node list
    // (it is cached per `entries`), now with the optimistic row in the DOM.
    await act(() => {
      push({ success: true, append: true, appended: [{ id: 30, role: "assistant", text: "msg-30" }], data: { name: "alpha", online: true, status: "busy" } });
    }, 10);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    await act(() => { (globalThis as any).window.dispatchEvent(new (globalThis as any).window.Event("scroll")); }, 30);
    // No layout: every transcript row counts as scrolled past, so the bar pins
    // the newest user transcript row (msg-28). Counting the optimistic "user"
    // row would index past `shown` and hide the bar.
    const label = c.querySelector('[aria-label^="Pinned message"]')?.getAttribute("aria-label") ?? "";
    expect(label).toContain("msg-28");
  });
});

describe("SessionView go-to-top with a windowed transcript", () => {
  const TOTAL = 921;
  const full = Array.from({ length: TOTAL }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));
  const rows = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>(".entry[data-entry-key]"));
  const textOf = (el: Element) => el.textContent?.match(/msg-\d+/)?.[0];
  let calls: string[] = [];
  let restore: (() => void) | null = null;
  const spyScroll = () => {
    const win = (globalThis as any).window;
    const origTo = win.scrollTo;
    const origBy = win.scrollBy;
    calls = [];
    win.scrollTo = (arg: any) => { calls.push(`to:${typeof arg === "object" ? arg.top : arg}`); };
    win.scrollBy = (_x: number, y: number) => { calls.push(`by:${y}`); };
    restore = () => { win.scrollTo = origTo; win.scrollBy = origBy; };
  };
  afterEach(() => { restore?.(); restore = null; });
  const mount921 = async () => {
    const initial = { success: true, data: { name: "alpha", entries: full.slice(-50), online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    await act(() => { sse.current().push({ success: true, data: { name: "alpha", entries: full, online: true, status: "idle" } }); }, 10);
    return r.container as HTMLElement;
  };

  it("ONE ↑ Top click mounts the whole history and lands at the first entry", async () => {
    const c = await mount921();
    expect(rows(c)).toHaveLength(100);
    spyScroll();
    // The click is real user input (the sentinel guard is open from here on).
    await act(() => { (c.querySelector("#scroll-top") as HTMLButtonElement).click(); }, 20);
    expect(rows(c)).toHaveLength(TOTAL);
    expect(textOf(rows(c)[0]!)).toBe("msg-0");
    expect(c.querySelector("[data-show-earlier]")).toBeNull();
    expect(c.querySelector("[data-earlier-sentinel]")).toBeNull();
    // scrollTo(0) is the final scroll and no anchoring scrollBy follows it.
    expect(calls.at(-1)).toBe("to:0");
    expect(calls.filter((x) => x.startsWith("by:"))).toEqual([]);
    // Still there a moment later (nothing re-anchors or re-windows).
    await act(() => {}, 30);
    expect(calls.at(-1)).toBe("to:0");
    expect(rows(c)).toHaveLength(TOTAL);
  });

  it("Home and Cmd/Ctrl+↑ outside text fields do the same; inside the chat input they do not", async () => {
    const c = await mount921();
    const win = (globalThis as any).window;
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    const typed = new win.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
    await act(() => { input.dispatchEvent(typed); }, 10);
    expect(typed.defaultPrevented).toBe(false);
    expect(rows(c)).toHaveLength(100);

    const home = new win.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
    await act(() => { document.body.dispatchEvent(home); }, 20);
    expect(home.defaultPrevented).toBe(true);
    expect(rows(c)).toHaveLength(TOTAL);
  });

  it("Cmd+↑ goes to the top too", async () => {
    const c = await mount921();
    spyScroll();
    const win = (globalThis as any).window;
    const ev = new win.KeyboardEvent("keydown", { key: "ArrowUp", metaKey: true, bubbles: true, cancelable: true });
    await act(() => { document.body.dispatchEvent(ev); }, 20);
    expect(rows(c)).toHaveLength(TOTAL);
    expect(calls.at(-1)).toBe("to:0");
  });

  it("with everything already mounted, ↑ Top is a plain scroll to 0", async () => {
    const initial = { success: true, data: { name: "alpha", entries: full.slice(0, 60), online: true, status: "idle" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act();
    spyScroll();
    await act(() => { (container.querySelector("#scroll-top") as HTMLButtonElement).click(); }, 10);
    expect(calls).toEqual(["to:0"]);
  });
});

describe("scroll to bottom is bar-aware", () => {
  // The landing is a deferred setTimeout: fake timers make each assertion
  // deterministic (advance past the delay inside act) instead of sleeping.
  // act() here is the async form: a bare act() wait is a real timer and
  // never resolves while timers are faked.
  beforeEach(() => { jest["useFakeTimers"](); });
  afterEach(() => { jest["useRealTimers"](); });
  const advance = async (ms: number) => { jest.advanceTimersByTime(ms); };

  const TOTAL = 400;
  const full = Array.from({ length: TOTAL }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));

  // The test DOM has no layout, so the geometry the helper reads is glued on:
  // the bottom bar reports BAR_HEIGHT and the tail row reports a DOM position
  // measured from the top of a VIEWPORT-tall page. What the helper computes
  // from those numbers is the whole contract.
  const VIEWPORT = 800;
  const BAR_HEIGHT = 186;
  const PAGE_HEIGHT = 10_000;
  const TAIL_TOP = 9_400;
  const TAIL_HEIGHT = 40;
  const GAP = 8;
  /** Where the tail's LAST edge must sit when the scroll lands. */
  const LANDING = TAIL_TOP + TAIL_HEIGHT - (VIEWPORT - BAR_HEIGHT - GAP);

  let scrollY = 0;
  let restore: (() => void) | null = null;
  let scrolls: number[] = [];

  const layout = (barHeight: number) => {
    const win = (globalThis as any).window;
    const proto = (globalThis as any).window.HTMLElement.prototype;
    const origRect = proto.getBoundingClientRect;
    const origTo = win.scrollTo;
    const origInner = Object.getOwnPropertyDescriptor(win, "innerHeight");
    const origScrollY = Object.getOwnPropertyDescriptor(win, "scrollY");
    const origOffset = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
    const origScrollHeight = Object.getOwnPropertyDescriptor(document.documentElement, "scrollHeight");
    scrollY = 0;
    scrolls = [];
    Object.defineProperty(win, "innerHeight", { configurable: true, get: () => VIEWPORT });
    Object.defineProperty(win, "scrollY", { configurable: true, get: () => scrollY });
    Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, get: () => PAGE_HEIGHT });
    Object.defineProperty(proto, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("aria-label") === "Session controls" ? barHeight : 0;
      },
    });
    win.scrollTo = (arg: any) => { const top = typeof arg === "object" ? arg.top : 0; scrolls.push(top); scrollY = top; };
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const tail = this.hasAttribute("data-entry-key") || this.hasAttribute("data-running-row") || this.hasAttribute("data-optimistic");
      const top = tail ? TAIL_TOP - scrollY : 0;
      const height = tail ? TAIL_HEIGHT : 0;
      return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON() {} };
    };
    restore = () => {
      proto.getBoundingClientRect = origRect;
      // Never read `proto.offsetHeight` here: it would invoke the getter above
      // with the prototype as `this`.
      if (origOffset) Object.defineProperty(proto, "offsetHeight", origOffset);
      else delete (proto as any).offsetHeight;
      win.scrollTo = origTo;
      if (origInner) Object.defineProperty(win, "innerHeight", origInner);
      if (origScrollY) Object.defineProperty(win, "scrollY", origScrollY);
      else delete win.scrollY;
      if (origScrollHeight) Object.defineProperty(document.documentElement, "scrollHeight", origScrollHeight);
      else delete (document.documentElement as any).scrollHeight;
    };
  };
  afterEach(() => { restore?.(); restore = null; });

  const mount = async () => {
    const initial = { success: true, data: { name: "alpha", entries: full.slice(-40), online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} layout={servedLayout(initial)} />);
    await act(async () => {});
    return r.container as HTMLElement;
  };

  it("the ↓ button lands the last row just above the bar, not under it", async () => {
    const c = await mount();
    layout(BAR_HEIGHT);
    await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
    expect(scrolls.at(-1)).toBe(LANDING);
    // Sanity: it is a bar offset SHORT of the naive bottom-of-page scroll.
    expect(scrolls.at(-1)!).toBeLessThan(PAGE_HEIGHT - VIEWPORT);
  });

  it("tracks the bar as it grows and shrinks", async () => {
    const c = await mount();
    layout(BAR_HEIGHT);
    await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
    const tall = scrolls.at(-1)!;
    restore?.();
    restore = null;
    layout(80);
    await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
    const short = scrolls.at(-1)!;
    // A shorter bar leaves more room below the tail, so it has to scroll less:
    // the landing moves UP the page by exactly the height the bar gave back.
    expect(short).toBeLessThan(tall);
    expect(tall - short).toBe(BAR_HEIGHT - 80);
  });

  it("a send scrolls the same way (the optimistic row is not left under the bar)", async () => {
    const c = await mount();
    layout(BAR_HEIGHT);
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    await act(async () => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); await advance(350); });
    expect(scrolls.length).toBeGreaterThan(0);
    expect(scrolls.at(-1)).toBe(LANDING);
  });

  it("autoscroll on transcript growth uses the bar-aware target", async () => {
    const c = await mount();
    layout(BAR_HEIGHT);
    await act(async () => { sse.current().push({ success: true, data: { name: "alpha", entries: full, online: true, status: "idle" } }); await advance(350); });
    expect(scrolls.at(-1)).toBe(LANDING);
  });
});

describe("identity cues in layout chips (V11)", () => {
  const peers = [
    { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "idle", online: true, hero: "PETER", launchedBy: "pty", updatedAt: 1 },
    { name: "owner", sessionId: "s2", cwd: "/work/alpha", status: "idle", online: true, hero: "SARAH", updatedAt: 2 },
    { name: "plain", sessionId: "s3", cwd: "/work/alpha", status: "idle", online: true, hero: "JAMES", updatedAt: 3 },
  ];
  const page = (initial: any) => ({
    success: true,
    data: { name: "alpha", sessionId: "s1", cwd: "/work/alpha", entries: [], online: true, status: "idle", ...initial },
  });
  const chip = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll("[data-session-chip]")].find((c) => c.textContent?.includes(name)) as HTMLElement;

  it("shows the pty badge exactly on the terminal-launched chip", async () => {
    const { container } = render(<SessionView name="alpha" initial={page({ peers, projectSize: 3 })} layout={servedLayout({ peers, projectSize: 3 })} />);
    await act();
    expect(chip(container, "alpha").querySelector('[data-launched-by="pty"]')).not.toBeNull();
    expect(chip(container, "owner").querySelector('[data-launched-by="pty"]')).toBeNull();
    expect(chip(container, "plain").querySelector('[data-launched-by="pty"]')).toBeNull();
  });

  it("gives the PO chip its own style, tag and avatar", async () => {
    const { container } = render(<SessionView name="alpha" initial={page({ peers, projectSize: 3 })} layout={servedLayout({ peers, projectSize: 3 })} />);
    await act();
    const po = chip(container, "owner");
    expect(po.querySelector("[data-po-tag]")?.textContent).toBe("PO");
    expect(po.className).toContain("bg-po-soft");
    expect(po.className).toContain("border-accent-po/40");
    // The violet avatar (accent-po fill), not the neutral one.
    expect(po.querySelector(".bg-accent-po")).not.toBeNull();
    // A non-PO chip carries none of it.
    expect(chip(container, "plain").querySelector("[data-po-tag]")).toBeNull();
  });

  it("renders the hero avatar (identity), not the no-hero fallback", async () => {
    const { container } = render(<SessionView name="alpha" initial={page({ peers, projectSize: 3 })} layout={servedLayout({ peers, projectSize: 3 })} />);
    await act();
    // The avatar is server-rendered: each chip's hero initial is in the HTML.
    const cases: [string, string][] = [["alpha", "P"], ["owner", "S"], ["plain", "J"]];
    for (const [name, initial] of cases) {
      const av = chip(container, name).querySelector("[aria-hidden='true']") as HTMLElement;
      expect(av.textContent).toContain(initial);
      expect(av.textContent).not.toContain(">_");
    }
  });
});

describe("layout mode keeps the page's behaviour (V13)", () => {
  const page = (initial: any = {}) => ({
    success: true,
    data: { name: "alpha", sessionId: "s1", cwd: "/work/alpha", entries: [], online: true, status: "idle", ...initial },
  });

  it("layout mode draws one switcher strip and one fixed controls bar (V13)", async () => {
    const peers = [
      { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "idle", online: true, updatedAt: 1 },
      { name: "beta", sessionId: "s2", cwd: "/work/alpha", status: "busy", online: true, updatedAt: 2 },
    ];
    const initial = page({ peers, projectSize: 2 });
    await import("../../../../../mods/session-switcher.mod");
    const { container } = render(<SessionView name="alpha" initial={initial} layout={servedLayout(initial)} />);
    await act();
    // One strip (the layout block's, fed by the page's live slot), not the
    // bar's too - and the bar stays for the composer, pinned to the viewport.
    expect(container.querySelectorAll("[data-switcher-strip]").length).toBe(1);
    const bars = container.querySelectorAll('[aria-label="Session controls"]');
    expect(bars.length).toBe(1);
    expect((bars[0] as HTMLElement).className).toContain("fixed");
  });

  it("the switcher trigger opens the dialog", async () => {
    const peers = [
      { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "idle", online: true, updatedAt: 1 },
      { name: "beta", sessionId: "s2", cwd: "/work/alpha", status: "busy", online: true, updatedAt: 2 },
    ];
    const initial = page({ peers, projectSize: 2 });
    await import("../../../../../mods/session-switcher.mod");
    const { container } = render(<SessionView name="alpha" initial={initial} layout={servedLayout(initial)} />);
    await act();
    const trigger = container.querySelector("[data-switcher-open]") as HTMLElement;
    expect(trigger).toBeTruthy();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await act(() => { trigger.click(); }, 50);
    expect(container.querySelector('[role="dialog"]')).toBeTruthy();
  });

  it("send in the layout composer sends the typed text through the page's textarea ref", async () => {
    const initial = page();
    // The layout's blocks are lazy mods: warm the composer's chunk first.
    await import("../../../../../mods/composer.mod");
    const { container } = render(<SessionView name="alpha" initial={initial} layout={servedLayout(initial)} />);
    await act(() => new Promise((r) => setTimeout(r, 100)), 100);
    // Exactly one composer: the slot must replace the block, not add a copy.
    expect(container.querySelectorAll("#chat-input").length).toBe(1);
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    expect(input).toBeTruthy();
    // The real ref, not the mod's own: send reads this element's value.
    input.value = "hello from layout";
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(() => { btn.click(); }, 50);
    expect(input.value).toBe("");
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();
  });
});
