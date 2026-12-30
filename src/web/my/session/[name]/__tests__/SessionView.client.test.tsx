import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { render, screen, act, cleanIt } from "reshow-unit";
import React from "react";
import SessionView, { forgetAutoScroll } from "../SessionView.client";
import { forgetPeers } from "../project-sessions";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

const defaultInitial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
let bootInitial: any = defaultInitial;
const sse = createSseTestSession();
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;

// REASON: Assigning the inherited method back leaves an own copy on happy-dom's shared
// HTMLElement.prototype, which hides later Element.prototype stubs in other test files. Restoring by
// descriptor does not.
const rectDescriptor = (proto: object) => Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
function restoreRect(proto: object, saved: PropertyDescriptor | undefined) {
  if (saved) Object.defineProperty(proto, "getBoundingClientRect", saved);
  else delete (proto as Record<string, unknown>).getBoundingClientRect;
}

const setUp = () => {
  forgetAutoScroll();
  forgetPeers();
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
      // REASON: The boot payload is echoed so that the fetch on mount changes no state.
      const boot = bootInitial;
      return { json: async () => boot ?? { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } } as any;
    }
    if (String(url).includes("/my/api/talk")) {
      return { json: async () => ({ success: true, data: { success: true, message: "sent" } }) } as any;
    }
    return { json: async () => ({}) } as any;
  });
};
beforeEach(setUp);

const tearDown = () => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
  if (originalGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
  else (globalThis as any).getComputedStyle = originalGetComputedStyle;
};
afterEach(tearDown);
const fresh = () => { tearDown(); setUp(); };

describe("SessionView client", () => {
  it("renders the chat input and send button", async () => {
    render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    expect(screen().getByPlaceholderText(/Send a message/i)).toBeTruthy();
    const btn = (document as any).querySelector("#chat-send");
    expect(btn).toBeTruthy();
  });

  const headerFor = async (data: Record<string, unknown>) => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, ...data } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    return container.querySelector("#session-state")?.textContent ?? "";
  };

  it("the header says the state in words, with the reason for a wait", () => inTurn({
    "shows an idle status in the header": async () => {
      expect(await headerFor({ status: "idle" })).toBe("💤 idle · 🟢 online");
    },
    "shows a busy status in the header": async () => {
      expect(await headerFor({ status: "busy" })).toBe("💻 busy · 🟢 online");
    },
    "shows a waiting status with its reason in the header": async () => {
      expect(await headerFor({ status: "waiting", waitingFor: "permission prompt" })).toBe(
        "✋ waiting — Waiting for approval in the terminal · 🟢 online",
      );
    },
    "names an unknown waiting reason generically and keeps its raw words": async () => {
      expect(await headerFor({ status: "waiting", waitingFor: "AskUserQuestion" })).toBe(
        "✋ waiting — Waiting for you · AskUserQuestion · 🟢 online",
      );
    },
    "still says offline clearly in the header": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [], online: false, status: "offline" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      const text = container.querySelector("#session-state")?.textContent ?? "";
      expect(text).toContain("offline");
      expect(text).not.toContain("online ·");
    },
  }, fresh));

  it("keeps the frozen caution for a stopped session on load, with no resume control", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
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

  it("marks a truncated (aborted) step, and never a complete answer", () => inTurn({
    "marks a truncated (aborted) step so the partial text is not read as complete": async () => {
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
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();

      const marker = container.querySelector('[data-truncated="true"]') as HTMLElement | null;
      expect(marker).toBeTruthy();
      expect(marker!.textContent).toContain("the rest of this turn was not generated");
    },
    "does not mark a complete answer": async () => {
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
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();

      expect(container.querySelector('[data-truncated="true"]')).toBeNull();
    },
  }, fresh));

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

  it("submit clears the stored draft, so a remount does not restore a sent message", async () => {
    const key = "draft:Debug --init";
    window.sessionStorage.setItem(key, "hello");
    const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
    await act();
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    expect(input.value).toBe("hello");
    const btn = container.querySelector("#chat-send") as HTMLButtonElement;
    await act(() => { btn.click(); });
    expect(input.value).toBe("");
    expect(window.sessionStorage.getItem(key)).toBeNull();
    expect(container.textContent).toContain("hello");
    // REASON: A mouse click blurs the box before the send clears it, so leaving the session could save
    // the sent text as a draft.
    cleanIt({ withoutJsdom: true });
    expect(window.sessionStorage.getItem(key)).toBeNull();
    window.sessionStorage.clear();
  });

  it("mouse send (blur first) then leaving does not paste the message back", async () => {
    const key = "draft:Debug --init";
    const initial = { success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any;
    const first = render(<SessionView name="Debug --init" initial={initial} />);
    await act();
    const input = first.container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.focus();
    input.value = "hello";
    const Win = input.ownerDocument.defaultView as any;
    await act(() => { input.dispatchEvent(new Win.Event("input", { bubbles: true })); });
    // INFO: A mouse click blurs the box before the click handler runs, so the draft is saved with the
    // text that is about to be sent.
    await act(() => { input.blur(); });
    expect(window.sessionStorage.getItem(key)).toBe("hello");
    await act(() => { (first.container.querySelector("#chat-send") as HTMLButtonElement).click(); });
    cleanIt({ withoutJsdom: true });
    expect(window.sessionStorage.getItem(key)).toBeNull();
    const second = render(<SessionView name="Debug --init" initial={initial} />);
    await act();
    expect((second.container.querySelector("#chat-input") as HTMLTextAreaElement).value).toBe("");
    window.sessionStorage.clear();
  });

  it("the reconnecting note survives a snapshot mid-send and clears on a meta refresh", () => inTurn({
    "keeps reconnecting visible when an SSE snapshot arrives mid-send": async () => {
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

      // INFO: appendPrompt writes to the transcript, so SSE pushes an unchanged snapshot.
      await act(() => {
        sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
      }, 10);
      expect(state()).toContain("reconnecting");

      await act(() => {
        resolveTalk({ json: async () => ({ success: true, data: { success: true } }) });
      }, 50);
      expect(state()).not.toContain("reconnecting");
      expect(state()).toContain("online");
    },
    "clears reconnecting on a meta refresh when SSE never reconnects": async () => {
      (globalThis as any).fetch = sse.fetchMock(async () => ({ json: async () => ({ success: true, data: { entries: [], online: true, status: "idle" } }) }));
      const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
      await act();
      const state = () => container.querySelector("#session-state")?.textContent ?? "";
      await act(() => { sse.current().fail(); }, 10);
      expect(state()).toContain("reconnecting");

      // REASON: Turning auto-scroll off and on triggers catchUp, because SSE sends no snapshot in this
      // test.
      const autoscroll = container.querySelector("#autoscroll") as HTMLInputElement;
      await act(() => { autoscroll.click(); }, 10);
      await act(() => { autoscroll.click(); }, 50);
      expect(state()).not.toContain("reconnecting");
      expect(state()).toContain("online");
    },
  }, fresh));

  it("the pending message stays until the server's batch brings it", () => inTurn({
    "POST success keeps optimistic until server batch contains the content": async () => {
      const { container } = render(<SessionView name="Debug --init" initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle" } } as any} />);
      await act();
      const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
      input.value = "hello";
      const btn = container.querySelector("#chat-send") as HTMLButtonElement;
      await act(() => { btn.click(); }, 50);
      // INFO: The server has sent no batch yet, so the optimistic row must still be there.
      expect(container.querySelector("[data-optimistic]")).toBeTruthy();
      expect(container.querySelector("[data-optimistic]")?.textContent).toContain("sent");
    },
    "server batch arrival replaces all and removes optimistic": async () => {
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
      (window as any).__SERVER_ENTRIES__ = [{ role: "user", text: "hello" }];
      const checkbox = container.querySelector("#autoscroll") as HTMLInputElement;
      await act(() => { checkbox.click(); }, 10);
      await act(() => { checkbox.click(); }, 50);
      expect(container.querySelector("[data-optimistic]")).toBeNull();
    },
  }, fresh));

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
    // INFO: The older "hello" sits before the baseCount of the optimistic send.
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
    // REASON: A failed send keeps the image so that the user can retry without uploading it again.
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

  it("stops for good on HTTP 204, and aborts the request on unmount", () => inTurn({
    "stops without reconnecting on HTTP 204": async () => {
      let eventCalls = 0;
      globalThis.fetch = mock(async (url: string) => {
        if (String(url).includes("/events")) {
          eventCalls++;
          return new Response(null, { status: 204 });
        }
        return { json: async () => defaultInitial } as any;
      }) as unknown as typeof fetch;
      render(<SessionView name="Debug --init" initial={defaultInitial} />);
      await act();
      expect(eventCalls).toBe(1);
      await act(() => {}, 1200);
      expect(eventCalls).toBe(1);
    },
    "aborts the in-flight request on unmount": async () => {
      render(<SessionView name="Debug --init" initial={defaultInitial} />);
      await act();
      const signal = sse.fetchCalls.find((call) => call.url.includes("/events"))?.init?.signal as AbortSignal | undefined;
      expect(signal?.aborted).toBe(false);
      cleanIt({ withoutJsdom: true });
      expect(signal?.aborted).toBe(true);
    },
  }, fresh));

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
    // INFO: A thinking fold can come before the tool fold.
    const summary = Array.from(container.querySelectorAll("summary")).find((s) => /bash/i.test(s.textContent || "")) as HTMLElement;
    await act(() => { summary.click(); }, 50);
    expect(toolResultCalls.length).toBe(1);
    const updateBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Update") as HTMLButtonElement;
    expect(updateBtn).toBeTruthy();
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

  it("the running row: shown while busy or waiting, also with no entries; gone when idle", () => inTurn({
    "shows the running indicator in the transcript while busy": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      const running = container.querySelector("#chat-running");
      expect(running).not.toBeNull();
      expect(running?.textContent).toContain("Running");
      expect(container.querySelector("#chat-status #chat-running")).toBeNull();
    },
    "hides the running indicator when idle": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "idle" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      expect(container.querySelector("#chat-running")).toBeNull();
    },
    "shows the running indicator while waiting with the reason": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "waiting", waitingFor: "permission prompt" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      const running = container.querySelector("#chat-running");
      // REASON: A permission prompt is answered in the terminal, not in this UI.
      expect(running?.textContent).toContain("Waiting for approval in the terminal");
      expect(running?.textContent).toContain("permission prompt");
    },
    "shows the indicator even when the transcript is empty": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      expect(container.textContent).toContain("Loading session transcript...");
      expect(container.querySelector("#chat-running")).not.toBeNull();
    },
    "drops the running indicator when a busy session becomes idle": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      expect(container.querySelector("#chat-running")).not.toBeNull();
      await act(() => {
        sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
      }, 10);
      expect(container.querySelector("#chat-running")).toBeNull();
    },
  }, fresh));

  it("Interrupt is offered while busy or waiting, never when idle, and never as a Resume", () => inTurn({
    "puts Interrupt in the same row, after the running indicator, in the chat window": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [{ id: 1, role: "user", text: "hi" }], online: true, status: "busy" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      const row = container.querySelector("[data-running-row]") as HTMLElement;
      expect(row).not.toBeNull();
      const running = row.querySelector("#chat-running") as HTMLElement;
      const interruptBtn = row.querySelector("#chat-interrupt") as HTMLButtonElement;
      expect(running).not.toBeNull();
      expect(interruptBtn).not.toBeNull();
      expect(running.compareDocumentPosition(interruptBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(interruptBtn.getAttribute("aria-label")).toBe("Interrupt: stop the running turn (the session keeps running)");
      // INFO: The row belongs to the chat window: it follows the last entry and comes before the
      // bottom bar.
      const bar = container.querySelector('[role="region"][aria-label="Session controls"]') as HTMLElement;
      expect(bar.contains(row)).toBe(false);
      expect(row.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const lastEntry = container.querySelector(".entry[data-entry-key]") as HTMLElement;
      expect(lastEntry.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(running.className).toContain("entry");
      expect(running.className).toContain("text-xs");
      expect(container.querySelector("#chat-status #chat-interrupt")).toBeNull();
    },
    "offers Interrupt anyway while waiting, next to the indicator that explains the wait": async () => {
      // REASON: A session that waits on a permission prompt has a live turn, so it gets the control.
      // The label says "anyway" because an interrupt does not answer the prompt.
      const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "waiting", waitingFor: "permission prompt" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      expect(container.querySelector("#chat-running")).not.toBeNull();
      const interruptBtn = container.querySelector("#chat-interrupt") as HTMLButtonElement;
      expect(interruptBtn).not.toBeNull();
      expect(interruptBtn.textContent).toContain("Interrupt anyway");
      expect(interruptBtn.getAttribute("aria-label")).toContain("interrupting is not the way to answer it");
      expect(interruptBtn.disabled).toBe(false);
    },
    "offers no Interrupt when idle": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      expect(container.querySelector("#chat-interrupt")).toBeNull();
      expect(container.querySelector("[data-running-row]")).toBeNull();
    },
    "a busy push offers Interrupt, never Resume": async () => {
      const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      await act(() => {
        sse.current().push({ success: true, data: { entries: [], online: true, status: "busy" } });
      }, 10);
      expect(container.querySelector("#session-state")?.textContent).toContain("busy");
      expect(container.querySelector("#chat-interrupt")?.textContent).toContain("Interrupt");
      expect(container.textContent).not.toContain("Resume");
    },
  }, fresh));

  it("keeps the running indicator mounted when an optimistic entry reconciles", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    expect(container.querySelector("#chat-running")).not.toBeNull();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [{ role: "user", text: "hi" }], online: true, status: "busy" } });
    }, 10);
    expect(container.querySelector("#chat-running")).not.toBeNull();
  });

  // REASON: SSE pushes do not carry `stopped`, so the frozen flag keeps its own state while the badge
  // comes from meta.
  it("SIGSTOP-style push (status idle) shows the idle badge and never a Resume", async () => {
    const initial = { success: true, data: { name: "alpha", entries: [], online: true, status: "idle", stopped: true } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    // REASON: An idle session has no turn to stop, so no control is offered.
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    await act(() => {
      sse.current().push({ success: true, data: { entries: [], online: true, status: "idle" } });
    }, 10);
    expect(container.querySelector("#session-state")?.textContent).toContain("idle");
    expect(container.textContent).not.toContain("Resume");
  });

  // INFO: An interrupt stops the turn, not the process, so the next message continues the session.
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

  it("after a stopped turn the row says turn stopped, not Running", () => inTurn({
    "after a stopped turn with an idle status the row says turn stopped, not Running": async () => {
      mockInterrupt({ success: true, turnStopped: true, idle: false, via: "terminal" }, "idle");
      const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
      bootInitial = busy;
      const { container } = render(<SessionView name="alpha" initial={busy as any} />);
      await act();
      await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
      const indicator = container.querySelector("#chat-running") as HTMLElement;
      expect(indicator).not.toBeNull();
      expect(indicator.getAttribute("role")).toBe("status");
      expect(indicator.textContent).toContain("turn stopped");
      expect(indicator.textContent).not.toContain("Running");
      expect(indicator.textContent).not.toContain("elapsed");
      expect(indicator.querySelector(".chat-running-dot")).toBeNull();
      expect(container.querySelector("#turn-stopped")?.textContent).toContain("send a message to start a new turn");
    },
    "keeps saying turn stopped when the stop is not in doubt": async () => {
      // INFO: `confirmed` is null when the stop is not in doubt.
      mockInterrupt(
        { success: true, turnStopped: true, idle: false, via: "terminal", confirmed: null },
        "idle",
      );
      const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
      bootInitial = busy;
      const { container } = render(<SessionView name="alpha" initial={busy as any} />);
      await act();
      await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
      const marker = container.querySelector("#turn-stopped") as HTMLElement;
      expect(marker.textContent).toContain("turn stopped");
      expect(marker.textContent).not.toContain("not confirmed");
    },
  }, fresh));

  it("does not present an unconfirmed \"now\" abort as a stopped turn", async () => {
    // REASON: The server reports confirmed:false when the session did not go idle in time, so the UI
    // must not claim that the turn stopped.
    mockInterrupt(
      { success: true, turnStopped: true, idle: false, via: "now", confirmed: false },
      "idle",
    );
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const marker = container.querySelector("#turn-stopped") as HTMLElement;
    expect(marker.textContent).toContain("not confirmed");
    expect(marker.textContent).toContain("may still be working");
    expect(marker.textContent).not.toContain("turn stopped ·");
    const indicator = container.querySelector("#chat-running") as HTMLElement;
    expect(indicator.textContent).not.toContain("turn stopped");
    expect(indicator.textContent).toContain("stop not confirmed");
    expect(indicator.textContent).not.toContain("elapsed");
  });

  describe("after /clear the new conversation starts without the old turn's stop", () => {
    const at = (transcript: string, over: object = {}) => ({ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", process: "1@a", sessionId: transcript, transcriptPath: `/p/${transcript}.jsonl`, ...over } });
    const stopRow = (c: HTMLElement) => c.querySelector("[data-running-row]")?.textContent ?? "";
    const stopThen = async (reply: object) => {
      mockInterrupt(reply, "idle");
      bootInitial = at("old", { status: "busy" });
      const { container } = render(<SessionView name="alpha" initial={bootInitial} />);
      await act();
      await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
      return container;
    };

    it("a confirmed, an unconfirmed and a failed stop are all forgotten", async () => {
      for (const [reply, says] of [
        [{ success: true, turnStopped: true, idle: false, via: "terminal", discarded: 2 }, "turn stopped"],
        [{ success: true, turnStopped: true, idle: false, via: "now", confirmed: false }, "not confirmed"],
        [{ success: false, error: "no terminal" }, "Could not stop the turn"],
      ] as const) {
        const c = await stopThen(reply);
        expect(stopRow(c)).toContain(says);
        // INFO: This push has the same transcript, so it changes nothing.
        await act(() => { sse.current().push(at("old")); }, 10);
        expect(stopRow(c)).toContain(says);
        await act(() => { sse.current().push(at("new")); }, 10);
        expect([says, stopRow(c)]).toEqual([says, ""]);
        cleanIt({ withoutJsdom: true });
      }
    });

    it("a stop still on its way when /clear lands says nothing in the new conversation", () => inTurn({
      ...Object.fromEntries([{ success: true, turnStopped: true, idle: false, via: "terminal" }, { success: false, error: "no terminal" }].map((reply) => [
        `a stop still on its way when /clear lands says nothing in the new conversation (success: ${reply.success})`, async () => {
          let answer!: (v: unknown) => void;
          mockInterrupt(new Promise((r) => (answer = r)), "idle");
          bootInitial = at("old", { status: "busy" });
          const { container } = render(<SessionView name="alpha" initial={bootInitial} />);
          await act();
          await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 10);
          await act(() => { sse.current().push(at("new")); }, 10);
          await act(() => { answer(reply); }, 50);
          expect(stopRow(container)).toBe("");
        }
      ])),
    }, fresh));
  });

  it("an idle answer says turn stopped only when a command was ended", () => inTurn(
    Object.fromEntries(([[1, true], [0, false]] as const).map(([commandsStopped, says]) => [
      `commandsStopped: ${commandsStopped}`, async () => {
        mockInterrupt({ success: true, turnStopped: false, idle: true, via: null, commandsStopped, discarded: 0 }, "idle");
        bootInitial = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
        const { container } = render(<SessionView name="alpha" initial={bootInitial} />);
        await act();
        await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
        expect(container.querySelector("#turn-stopped")?.textContent.includes("turn stopped") ?? false).toBe(says);
      },
    ])), fresh));

  it("never offers Resume after an ordinary Interrupt, and says what it discarded", async () => {
    // REASON: The discarded messages are the user's own, so the UI must say how many were dropped.
    const calls = mockInterrupt(
      { success: true, turnStopped: true, idle: false, via: "terminal", discarded: 2 },
      "idle",
    );
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    // REASON: The session is idle and nothing is held, so there is nothing to interrupt or resume.
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    expect(container.querySelector("#queue-held")).toBeNull();
    expect(container.querySelector("#turn-frozen")).toBeNull();
    expect(container.textContent).not.toContain("Resume");
    const marker = container.querySelector("#turn-stopped");
    expect(marker?.textContent).toContain("discarded 2 queued messages");
    expect(marker?.textContent).toContain("send a message to start a new turn");
    expect(calls.filter((c) => c.url.includes("/resume"))).toHaveLength(0);
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("a waiting status after a stop supersedes the stopped turn", async () => {
    // REASON: A session that is busy or waiting again no longer has a stopped turn, so the marker goes
    // away.
    mockInterrupt({ success: true, turnStopped: true, idle: false, via: "terminal" }, "idle");
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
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

  it("Interrupt stops the turn, keeps the input, and can be pressed again", () => inTurn({
    "Interrupt stops the turn (not the process) and keeps the input enabled": async () => {
      const calls = mockInterrupt({ success: true, turnStopped: true, via: "terminal" });
      const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
      bootInitial = busy;
      const { container } = render(<SessionView name="alpha" initial={busy as any} />);
      await act();
      await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
      // INFO: The route has one mode, so the request carries only the name.
      expect(calls.find((c) => c.url.includes("/interrupt"))?.body).toEqual({ name: "alpha" });
      expect(calls.find((c) => c.url.includes("/resume"))).toBeUndefined();
      const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
      expect(input.disabled).toBe(false);
      expect((container.querySelector("#chat-send") as HTMLButtonElement).disabled).toBe(false);
      const marker = container.querySelector("#turn-stopped");
      expect(marker?.textContent).toContain("turn stopped");
      expect(marker?.textContent).toContain("send a message to start a new turn");
      expect(container.textContent).not.toContain("process frozen");
      // REASON: A confirmed stop has nothing to retry, so the label points at the next message.
      expect(container.querySelector("#chat-interrupt")?.getAttribute("aria-label")).toContain(
        "The turn was stopped",
      );
    },
    // REASON: The client may send the request again because stopTurn re-reads the live status and sends
    // no Escape to an idle session, which could exit the TUI.
    "Interrupt can be pressed again to retry a stop that did not take": async () => {
      const calls = mockInterrupt({ success: true, turnStopped: true, idle: false, via: "now", confirmed: false });
      const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
      bootInitial = busy;
      const { container } = render(<SessionView name="alpha" initial={busy as any} />);
      await act();
      const interruptBtn = () => container.querySelector("#chat-interrupt") as HTMLButtonElement;
      await act(() => { interruptBtn().click(); }, 50);
      expect(calls.filter((c) => c.url.includes("/interrupt"))).toHaveLength(1);
      expect(interruptBtn().disabled).toBe(false);
      expect(interruptBtn().getAttribute("aria-label")).toContain("Interrupt again");
      await act(() => { interruptBtn().click(); }, 50);
      expect(calls.filter((c) => c.url.includes("/interrupt"))).toHaveLength(2);
    },
  }, fresh));

  it("submitting after Interrupt sends the message and continues the turn", async () => {
    const calls = mockInterrupt({ success: true, turnStopped: true, via: "terminal" });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "keep going with this";
    await act(() => { (container.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    const talk = calls.find((c) => c.url.includes("/my/api/talk"));
    expect(talk?.body).toEqual({ name: "alpha", message: "keep going with this", sendId: expect.any(String) });
    // INFO: The message itself continues the session; no resume request is sent.
    expect(calls.find((c) => c.url.includes("/resume"))).toBeUndefined();
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(container.textContent).toContain("keep going with this");
  });

  it("says the process is frozen and that the next message wakes it", async () => {
    mockInterrupt({ success: true, frozen: true, turnStopped: true, via: "sigstop", discarded: 0 });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    const frozen = container.querySelector("#turn-frozen");
    expect(frozen?.textContent).toContain("frozen");
    // REASON: The next message wakes the frozen process and its old turn, and the user must know that
    // before sending.
    expect(frozen?.textContent).toContain("your next message wakes it");
    expect(frozen?.textContent).toContain("frozen turn continues");
    // REASON: A frozen turn is suspended, not stopped, so "send a message to start a new turn" would
    // be wrong here.
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(frozen?.textContent).not.toContain("Resume");
    expect(container.textContent).not.toContain("Resume");
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("shows the real state when the turn could not be stopped", async () => {
    mockInterrupt({
      success: false,
      error: "this session has no use-code-cli terminal to send Escape to, and its messaging socket does not serve interrupt frames",
    });
    const busy = { success: true, data: { name: "alpha", entries: [], online: true, status: "busy" } };
    bootInitial = busy;
    const { container } = render(<SessionView name="alpha" initial={busy as any} />);
    await act();
    await act(() => { (container.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 50);
    expect(container.querySelector("#turn-stopped")).toBeNull();
    expect(container.querySelector("#chat-interrupt")?.textContent).toContain("Interrupt");
    expect(container.querySelector("#chat-interrupt")?.textContent).not.toContain("Resume");
    const err = container.querySelector("#interrupt-error");
    expect(err?.textContent).toContain("Could not stop the turn");
    expect(err?.textContent).toContain("does not serve interrupt frames");
    expect((container.querySelector("#chat-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

});

describe("SessionView with the text-stripped server payload", () => {
  it("renders html-only and text-only entries and still reconciles an optimistic send", async () => {
    const { stripRedundantText } = await import("../session-data");
    // INFO: The payload has the shape that /my/api/session and the SSE route send for these entries.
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
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    const bodies = [...container.querySelectorAll(".entry-body")].map((el: any) => el.innerHTML);
    expect(bodies).toEqual(["<p><strong>bold</strong> reply</p>", "plain text only"]);

    const input = container.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "hello";
    await act(() => { (container.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    expect(container.querySelector("[data-optimistic]")).toBeTruthy();

    // INFO: The saved user entry has both text and html, and text survives the strip.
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
    const r = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    return r.container as HTMLElement;
  };

  it("the SSR tail shows at once; the snapshot adds the older rows and keeps its nodes", () => inTurn({
    "renders the SSR tail immediately, with no loading placeholder": async () => {
      const c = await mountTail();
      expect(c.textContent).not.toContain("Loading session transcript...");
      expect(c.querySelectorAll(".entry")).toHaveLength(TAIL);
      expect(c.textContent).toContain(`msg-${TOTAL - 1}`);
      expect(c.textContent).not.toContain(`msg-${TOTAL - TAIL - 1}`);
    },
    "the SSE snapshot fills in older entries with no duplicates": async () => {
      const c = await mountTail();
      await act(() => { pushSnapshot(full); }, 10);
      const rows = () => Array.from(c.querySelectorAll(".entry[data-role]")).map((el) => el.textContent?.match(/msg-\d+/)?.[0]);
      // INFO: Only the newest RENDER_WINDOW (100) of the 120 entries are mounted.
      expect(rows()).toEqual(full.slice(-100).map((e) => e.text));
      expect(new Set(rows()).size).toBe(100);
      await act(() => { (c.querySelector("[data-show-earlier]") as HTMLButtonElement).click(); }, 10);
      expect(rows()).toEqual(full.map((e) => e.text));
      expect(new Set(rows()).size).toBe(TOTAL);
    },
    "keeps each SSR row's DOM node across the snapshot (keyed by entry id)": async () => {
      const c = await mountTail();
      const newestBefore = rowFor(c, `msg-${TOTAL - 1}`);
      const oldestTailBefore = rowFor(c, `msg-${TOTAL - TAIL}`);
      expect(newestBefore).toBeTruthy();
      await act(() => { pushSnapshot(full); }, 10);
      // REASON: Index keys would reuse these nodes for msg-49 and msg-0 and remount the rows at the
      // end.
      expect(rowFor(c, `msg-${TOTAL - 1}`)).toBe(newestBefore);
      expect(rowFor(c, `msg-${TOTAL - TAIL}`)).toBe(oldestTailBefore);
    },
  }, fresh));

  it("an older identical message never evicts a send made in the tail-only window", () => inTurn({
    "a send during the tail-only window is not evicted by an older identical message": async () => {
      const older = full.map((e) => (e.id === 10 ? { ...e, text: "continue" } : e));
      const c = await mountTail();
      const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
      input.value = "continue";
      await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
      expect(c.querySelector("[data-optimistic]")).toBeTruthy();
      // INFO: The old "continue" in the full transcript (id 10) is from before the send.
      await act(() => { pushSnapshot(older); }, 10);
      expect(c.querySelector("[data-optimistic]")).toBeTruthy();
      // INFO: This echo has a newer id, so it does replace the optimistic row.
      await act(() => { pushSnapshot([...older, { id: TOTAL, role: "user", text: "continue" }]); }, 10);
      expect(c.querySelector("[data-optimistic]")).toBeNull();
    },
    "baseId guard: an old identical message beyond the tail's index range is ignored": async () => {
      // INFO: The entry with id 60 sits at index 60, after baseCount 50, so a check of the index alone
      // would match it.
      const older = full.map((e) => (e.id === 60 ? { ...e, text: "again" } : e));
      const c = await mountTail();
      const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
      input.value = "again";
      await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
      await act(() => { pushSnapshot(older); }, 10);
      expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    },
  }, fresh));

});

describe("SessionView windowed rendering", () => {
  // REASON: The scroll to the bottom comes from a 300 ms setTimeout, so the timers are faked to avoid
  // a real wait. act() must be the async form here, because its bare form waits on a real timer and
  // never resolves.
  const fake = () => { jest["useFakeTimers"](); };
  beforeEach(fake);
  const real = () => { jest["useRealTimers"](); };
  afterEach(real);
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
    const r = render(<SessionView name="alpha" initial={initial as any} />);
    await act(async () => {});
    await act(async () => { snapshot(full); await advance(10); });
    return r.container as HTMLElement;
  };

  // INFO: The simulated layout has rows of 40px in DOM order on a page that scrolls.
  let scrollY = 0;
  let restore: (() => void) | null = null;
  const fakeLayout = () => {
    const proto = (globalThis as any).window.HTMLElement.prototype;
    const origRect = rectDescriptor(proto);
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
      restoreRect(proto, origRect);
      win.scrollBy = origScrollBy;
      win.scrollTo = origScrollTo;
      if (desc) Object.defineProperty(win, "scrollY", desc);
      else delete win.scrollY;
    };
  };
  const dropLayout = () => { restore?.(); restore = null; };
  afterEach(dropLayout);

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

  it("'Show earlier' mounts batch after batch up to the start, keeping the reader's place", () => inTurn({
    "'Show earlier' mounts the next batch and keeps the first visible row's viewport offset": async () => {
      const c = await mount921();
      fakeLayout();
      const first = rows(c)[0]!;
      const before = first.getBoundingClientRect().top;
      await act(async () => { (c.querySelector("[data-show-earlier]") as HTMLButtonElement).click(); await advance(10); });
      expect(rows(c)).toHaveLength(200);
      expect(textOf(rows(c)[0]!)).toBe("msg-721");
      // REASON: The same DOM node proves that the row was not remounted. The offset may differ by a
      // few pixels.
      const again = c.querySelector('[data-entry-key="id-821"]') as HTMLElement;
      expect(again).toBe(first);
      expect(Math.abs(again.getBoundingClientRect().top - before)).toBeLessThanOrEqual(2);
      expect(c.querySelector("[data-show-earlier]")!.textContent).toBe("Show earlier messages (721)");
    },
    "the button reaches the start; then it disappears": async () => {
      const c = await mount921();
      for (let i = 0; i < 9; i++) {
        const b = c.querySelector("[data-show-earlier]") as HTMLButtonElement | null;
        if (!b) break;
        await act(async () => { b.click(); await advance(5); });
      }
      expect(rows(c)).toHaveLength(TOTAL);
      expect(textOf(rows(c)[0]!)).toBe("msg-0");
      expect(c.querySelector("[data-show-earlier]")).toBeNull();
    },
  }, () => { dropLayout(); real(); fresh(); fake(); }));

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
      // INFO: On first paint the sentinel is visible for a moment before auto-scroll, without any user
      // input.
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
        // REASON: The scroll waits 300 ms after growth so that the padding of the bottom bar has
        // settled. The test fires that timer instead of waiting.
        await advance(350);
      });
      const r = rows(c);
      // INFO: The window grew by one row, so msg-821 is still mounted.
    expect(r).toHaveLength(101);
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
    // INFO: The test DOM has no layout, so every row counts as scrolled past and the bar picks the
    // last mounted user row. An index into the full list would give msg-98 instead of msg-920.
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

  it("every row has a unique, stable key after appends, with or without an id", () => inTurn({
    "every mounted transcript row has a unique data-entry-key after appends": async () => {
      const initial = { success: true, data: { name: "alpha", entries: snap.slice(-10), online: true, status: "busy" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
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
      // REASON: The busy indicator uses the .entry class only for its style, so it is not counted as a
      // transcript row.
      const running = c.querySelector("#chat-running")!;
      expect(running).not.toBeNull();
      expect(running.hasAttribute("data-entry-key")).toBe(false);
      expect(c.querySelectorAll(".entry[data-entry-key]")).toHaveLength(34);
    },
    "an id-less appended entry still gets a stable fallback key": async () => {
      const initial = { success: true, data: { name: "alpha", entries: snap, online: true, status: "idle" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act();
      await act(() => {
        push({ success: true, append: true, appended: [{ role: "assistant", text: "no-id" }], data: { name: "alpha", online: true, status: "idle" } });
      }, 10);
      const last = Array.from((container as HTMLElement).querySelectorAll(".entry[data-entry-key]")).at(-1)!;
      expect(last.textContent).toContain("no-id");
      expect(last.getAttribute("data-entry-key")).toBe("i-30");
    },
  }, fresh));

  it("the context bar ignores optimistic and indicator rows (they share .entry)", async () => {
    const initial = { success: true, data: { name: "alpha", entries: snap, online: true, status: "busy" } };
    bootInitial = initial;
    const { container } = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    const c = container as HTMLElement;
    const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
    input.value = "pending one";
    await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 50);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    // REASON: updateBar caches its node list per `entries`, so an append during the send refreshes it
    // with the optimistic row in the DOM.
    await act(() => {
      push({ success: true, append: true, appended: [{ id: 30, role: "assistant", text: "msg-30" }], data: { name: "alpha", online: true, status: "busy" } });
    }, 10);
    expect(c.querySelector("[data-optimistic]")).toBeTruthy();
    await act(() => { (globalThis as any).window.dispatchEvent(new (globalThis as any).window.Event("scroll")); }, 30);
    // INFO: The test DOM has no layout, so the bar pins the newest user row of the transcript
    // (msg-28). Counting the optimistic row would index past `shown` and hide the bar.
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
  const dropSpy = () => { restore?.(); restore = null; };
  afterEach(dropSpy);
  const mount921 = async () => {
    const initial = { success: true, data: { name: "alpha", entries: full.slice(-50), online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} />);
    await act();
    await act(() => { sse.current().push({ success: true, data: { name: "alpha", entries: full, online: true, status: "idle" } }); }, 10);
    return r.container as HTMLElement;
  };

  it("↑ Top, Home and Cmd/Ctrl+↑ mount the whole history and land at the first entry", () => inTurn({
    "ONE ↑ Top click mounts the whole history and lands at the first entry": async () => {
      const c = await mount921();
      expect(rows(c)).toHaveLength(100);
      spyScroll();
      // REASON: The click counts as real user input, which opens the guard of the sentinel.
      await act(() => { (c.querySelector("#scroll-top") as HTMLButtonElement).click(); }, 20);
      expect(rows(c)).toHaveLength(TOTAL);
      expect(textOf(rows(c)[0]!)).toBe("msg-0");
      expect(c.querySelector("[data-show-earlier]")).toBeNull();
      expect(c.querySelector("[data-earlier-sentinel]")).toBeNull();
      expect(calls.at(-1)).toBe("to:0");
      expect(calls.filter((x) => x.startsWith("by:"))).toEqual([]);
      // REASON: A later scroll or window change would show only after a moment, so the position is
      // checked again.
      await act(() => {}, 30);
      expect(calls.at(-1)).toBe("to:0");
      expect(rows(c)).toHaveLength(TOTAL);
    },
    "Home and Cmd/Ctrl+↑ outside text fields do the same; inside the chat input they do not": async () => {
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
    },
    "Cmd+↑ goes to the top too": async () => {
      const c = await mount921();
      spyScroll();
      const win = (globalThis as any).window;
      const ev = new win.KeyboardEvent("keydown", { key: "ArrowUp", metaKey: true, bubbles: true, cancelable: true });
      await act(() => { document.body.dispatchEvent(ev); }, 20);
      expect(rows(c)).toHaveLength(TOTAL);
      expect(calls.at(-1)).toBe("to:0");
    },
  }, () => { dropSpy(); fresh(); }));

  it("with everything already mounted, ↑ Top is a plain scroll to 0", async () => {
    // REASON: Mounting schedules a scroll to the bottom after 300 ms, which is also scrollTo(0)
    // without a layout. Fake timers run it before the spy is set, so it cannot add a stray "to:0".
    jest["useFakeTimers"]();
    try {
      const initial = { success: true, data: { name: "alpha", entries: full.slice(0, 60), online: true, status: "idle" } };
      bootInitial = initial;
      const { container } = render(<SessionView name="alpha" initial={initial as any} />);
      await act(async () => {});
      await act(async () => { jest.advanceTimersByTime(1000); });
      spyScroll();
      await act(async () => { (container.querySelector("#scroll-top") as HTMLButtonElement).click(); });
      expect(calls).toEqual(["to:0"]);
      await act(async () => { jest.advanceTimersByTime(1000); });
      expect(calls).toEqual(["to:0"]);
    } finally {
      jest["useRealTimers"]();
    }
  });
});

describe("the pending bottom landing never outlives what the user asked for", () => {
  // REASON: Without a layout a scroll to the bottom would look like ↑ Top, so every row reports its
  // bottom at ROW_BOTTOM: the bottom is "to:<LANDING>" and ↑ Top is "to:0". Fake timers make the 300
  // ms delay exact.
  const fake = () => { jest["useFakeTimers"](); };
  beforeEach(fake);
  const real = () => { jest["useRealTimers"](); };
  afterEach(real);

  const VIEWPORT = 800;
  const ROW_BOTTOM = 5_000;
  const entries = Array.from({ length: 60 }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));
  let calls: string[] = [];
  let restore: (() => void) | null = null;
  const fakeLayout = () => {
    const win = (globalThis as any).window;
    const proto = win.HTMLElement.prototype;
    const origRect = rectDescriptor(proto);
    const origTo = win.scrollTo;
    const origBy = win.scrollBy;
    const origInner = Object.getOwnPropertyDescriptor(win, "innerHeight");
    Object.defineProperty(win, "innerHeight", { configurable: true, get: () => VIEWPORT });
    proto.getBoundingClientRect = () =>
      ({ top: ROW_BOTTOM - 40, bottom: ROW_BOTTOM, left: 0, right: 0, width: 0, height: 40, x: 0, y: ROW_BOTTOM - 40, toJSON() {} });
    calls = [];
    win.scrollTo = (arg: any) => { calls.push(`to:${typeof arg === "object" ? arg.top : arg}`); };
    win.scrollBy = (_x: number, y: number) => { calls.push(`by:${y}`); };
    restore = () => {
      restoreRect(proto, origRect);
      win.scrollTo = origTo;
      win.scrollBy = origBy;
      if (origInner) Object.defineProperty(win, "innerHeight", origInner);
      else delete win.innerHeight;
    };
  };
  const dropLayout = () => { restore?.(); restore = null; };
  afterEach(dropLayout);
  const mount = async () => {
    const initial = { success: true, data: { name: "alpha", entries, online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} />);
    await act(async () => {});
    return r;
  };
  const advance = async (ms: number) => { await act(async () => { jest.advanceTimersByTime(ms); }); };

  it("going to the top right after mount cancels the pending landing", () => inTurn({
    "lands a non-zero bottom in this layout (the probe the tests below rely on)": async () => {
      fakeLayout();
      await mount();
      await advance(1000);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.startsWith("to:") && c !== "to:0")).toBe(true);
    },
    "↑ Top right after mount stays at the top: the mount's landing is cancelled": async () => {
      fakeLayout();
      const { container } = await mount();
      // INFO: The scroll that the mount scheduled is still pending when ↑ Top is pressed.
      calls = [];
      await act(async () => { (container.querySelector("#scroll-top") as HTMLButtonElement).click(); });
      expect(calls).toEqual(["to:0"]);
      await advance(1000);
      expect(calls).toEqual(["to:0"]);
    },
    "Home right after mount is the same go-to-top and cancels the landing too": async () => {
      fakeLayout();
      await mount();
      calls = [];
      const win = (globalThis as any).window;
      await act(async () => { document.body.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })); });
      await advance(1000);
      expect(calls).toEqual(["to:0"]);
    },
  }, () => { dropLayout(); real(); fresh(); fake(); }));

  it("one pending landing at most, and none after an unmount", () => inTurn({
    "a new landing replaces the pending one instead of stacking a second scroll": async () => {
      fakeLayout();
      const { container } = await mount();
      calls = [];
      await advance(200);
      expect(calls).toEqual([]);
      await act(async () => { (container.querySelector("#scroll-bottom") as HTMLButtonElement).click(); });
      // INFO: The scrolls that the mount scheduled would have fired at 300 ms if they were not
      // replaced.
      await advance(200);
      expect(calls).toEqual([]);
      await advance(1000);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toBe("to:0");
    },
    "an unmount before the landing fires neither throws nor scrolls": async () => {
      fakeLayout();
      const { unmount } = await mount();
      calls = [];
      unmount();
      expect(() => jest.advanceTimersByTime(1000)).not.toThrow();
      expect(calls).toEqual([]);
    },
  }, () => { dropLayout(); real(); fresh(); fake(); }));

});

describe("scroll to bottom is bar-aware", () => {
  // REASON: The scroll is a delayed setTimeout, so fake timers replace a real wait. act() must be the
  // async form, because its bare form waits on a real timer and never resolves.
  const fake = () => { jest["useFakeTimers"](); };
  beforeEach(fake);
  const real = () => { jest["useRealTimers"](); };
  afterEach(real);
  const advance = async (ms: number) => { jest.advanceTimersByTime(ms); };

  const TOTAL = 400;
  const full = Array.from({ length: TOTAL }, (_, id) => ({ id, role: id % 2 ? "assistant" : "user", text: `msg-${id}` }));

  // REASON: The test DOM has no layout, so the bar reports BAR_HEIGHT and the last row reports a
  // position on a page of VIEWPORT height.
  const VIEWPORT = 800;
  const BAR_HEIGHT = 186;
  const PAGE_HEIGHT = 10_000;
  const TAIL_TOP = 9_400;
  const TAIL_HEIGHT = 40;
  const GAP = 8;
  /** INFO: The position of the bottom edge of the last row after the scroll. */
  const LANDING = TAIL_TOP + TAIL_HEIGHT - (VIEWPORT - BAR_HEIGHT - GAP);

  let scrollY = 0;
  let restore: (() => void) | null = null;
  let scrolls: number[] = [];

  const layout = (barHeight: number) => {
    const win = (globalThis as any).window;
    const proto = (globalThis as any).window.HTMLElement.prototype;
    const origRect = rectDescriptor(proto);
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
      restoreRect(proto, origRect);
      // REASON: Reading `proto.offsetHeight` here would call the getter above with the prototype as
      // `this`.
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
  const dropLayout = () => { restore?.(); restore = null; };
  afterEach(dropLayout);

  const mount = async () => {
    const initial = { success: true, data: { name: "alpha", entries: full.slice(-40), online: true, status: "idle" } };
    bootInitial = initial;
    const r = render(<SessionView name="alpha" initial={initial as any} />);
    await act(async () => {});
    return r.container as HTMLElement;
  };

  it("every way to the bottom lands the last row just above the bar", () => inTurn({
    "the ↓ button lands the last row just above the bar, not under it": async () => {
      const c = await mount();
      layout(BAR_HEIGHT);
      await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
      expect(scrolls.at(-1)).toBe(LANDING);
      // INFO: The scroll ends one bar offset before the bottom of the page.
      expect(scrolls.at(-1)!).toBeLessThan(PAGE_HEIGHT - VIEWPORT);
    },
    "tracks the bar as it grows and shrinks": async () => {
      const c = await mount();
      layout(BAR_HEIGHT);
      await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
      const tall = scrolls.at(-1)!;
      restore?.();
      restore = null;
      layout(80);
      await act(async () => { (c.querySelector("#scroll-bottom") as HTMLButtonElement).click(); await advance(350); });
      const short = scrolls.at(-1)!;
      // REASON: A shorter bar leaves more room below the last row, so the scroll is shorter by the
      // height that the bar lost.
      expect(short).toBeLessThan(tall);
      expect(tall - short).toBe(BAR_HEIGHT - 80);
    },
    "a send scrolls the same way (the optimistic row is not left under the bar)": async () => {
      const c = await mount();
      layout(BAR_HEIGHT);
      const input = c.querySelector("#chat-input") as HTMLTextAreaElement;
      input.value = "hello";
      await act(async () => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); await advance(350); });
      expect(scrolls.length).toBeGreaterThan(0);
      expect(scrolls.at(-1)).toBe(LANDING);
    },
    "autoscroll on transcript growth uses the bar-aware target": async () => {
      await mount();
      layout(BAR_HEIGHT);
      await act(async () => { sse.current().push({ success: true, data: { name: "alpha", entries: full, online: true, status: "idle" } }); await advance(350); });
      expect(scrolls.at(-1)).toBe(LANDING);
    },
  }, () => { dropLayout(); real(); fresh(); fake(); }));

});
