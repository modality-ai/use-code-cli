import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, screen, waitFor, cleanIt } from "reshow-unit";
import ProjectExec from "../ProjectExec.client";
import { named } from "../../../../../lib/__tests__/named-cases";
import { takeTimersOf } from "../../../../../lib/__tests__/own-timers";

let originalFetch: typeof fetch;
let calls: string[] = [];
const realClearInterval = globalThis.clearInterval;
let restoreSetInterval = () => {};
let activeIntervals = new Set<ReturnType<typeof setInterval>>();
let startedIntervals = 0;
/** The page did poll, and none of its polls is left. */
const expectPollingStopped = () => {
  expect(startedIntervals).toBeGreaterThan(0);
  expect(activeIntervals.size).toBe(0);
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function installFetch(handler: (url: string) => Promise<Response> | Response): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
}

async function setCommand(container: HTMLElement, value: string): Promise<void> {
  const field = container.querySelector("#bash-command") as HTMLInputElement;
  // Use the element's own window: reshow-unit renders into its own jsdom.
  // The native prototype setter bypasses React's value tracker so the input event fires.
  const win = field.ownerDocument.defaultView as any;
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function enableBackground(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector("#bash-background") as HTMLInputElement;
  await act(() => { toggle.click(); });
}

async function clickRun(container: HTMLElement): Promise<void> {
  const button = container.querySelector("#bash-run") as HTMLButtonElement;
  await act(() => { button.click(); });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  calls = [];
  // Track the screen's polling so "stopped polling" is asserted without sleeping.
  activeIntervals = new Set();
  startedIntervals = 0;
  restoreSetInterval = takeTimersOf("/use-pty-job-screen.ts", "setInterval", (real, ...args) => {
    const id = real(...args);
    activeIntervals.add(id);
    startedIntervals += 1;
    return id;
  });
  globalThis.clearInterval = ((id: any) => {
    activeIntervals.delete(id);
    (realClearInterval as any)(id);
  }) as typeof clearInterval;
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
  restoreSetInterval();
  globalThis.clearInterval = realClearInterval;
});

describe("ProjectExec header", () => {
  it("the header names the project and links its config, schedule and new session", async () => {
    await named("renders a gear link to the project config page", async () => {
      render(React.createElement(ProjectExec, { name: "foo" }));
      const link = screen().getByLabelText("Project config");
      expect(link.getAttribute("href")).toBe("/my/project/foo/config");
      expect(link.getAttribute("title")).toBe("Project config");
      expect(link.querySelector("svg")).not.toBeNull();
    });
    cleanIt({ withoutJsdom: true });
    await named("renders an Add schedule item link after the config link", async () => {
      render(React.createElement(ProjectExec, { name: "foo" }));
      const link = screen().getByLabelText("Add schedule item");
      expect(link.getAttribute("href")).toBe("/my/schedule/add?project=foo");
      expect(link.getAttribute("title")).toBe("Add schedule item");
      expect(link.querySelector("svg")).not.toBeNull();
      expect(link.querySelectorAll("svg path").length).toBeGreaterThan(2);
    });
    cleanIt({ withoutJsdom: true });
    await named("renders a Create session link after the schedule link", async () => {
      render(React.createElement(ProjectExec, { name: "foo" }));
      const link = screen().getByLabelText("Create session");
      expect(link.getAttribute("href")).toBe("/my/sessions/new?project=foo");
      expect(link.getAttribute("title")).toBe("Create session");
      expect(link.querySelector("svg")).not.toBeNull();
      // Order: config, schedule, create session.
      const labels = [...document.querySelectorAll("a[aria-label]")].map((a) => a.getAttribute("aria-label"));
      expect(labels).toEqual(["Project config", "Add schedule item", "Create session"]);
    });
    cleanIt({ withoutJsdom: true });
    await named("keeps the title compact on mobile with a full-title tooltip", async () => {
      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const heading = result.container.querySelector("h1") as HTMLHeadingElement;
      // Phase 20 §2: Home / Projects / foo, the name as the h1.
      expect(heading.textContent).toBe("foo");
      expect(heading.getAttribute("title")).toBe("foo");
      expect(heading.getAttribute("aria-current")).toBe("page");
      expect(heading.className).toContain("min-w-0");
      expect(heading.className).toContain("truncate");
    });
  });
});

describe("ProjectExec live PTY screen", () => {
  it("polls the rendered screen for a background job and stops when it exits", async () => {
    let screenCalls = 0;
    installFetch((url) => {
      if (url.includes("/exec")) {
        return jsonResponse({ success: true, jobId: "bg-1", pid: 100, log: "/tmp/bg.log" });
      }
      if (url.includes("/my/api/pty/screen")) {
        screenCalls += 1;
        return jsonResponse({ success: true, screen: `frame-${screenCalls}`, live: screenCalls < 2 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await enableBackground(container);
    await setCommand(container, "watch date");
    await clickRun(container);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("frame-2");
    });
    expect(container.textContent).toContain("Final screen");
    expect(calls.some((url) => url.includes("jobId=bg-1"))).toBe(true);

    // `live: false` cleared the polling interval: nothing keeps fetching.
    expectPollingStopped();
    expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("frame-2");
  });

  it("the screen keeps its columns: preformatted, wide characters and emoji in 2ch cells", async () => {
    await named("renders the PTY screen with terminal line height and preformatted whitespace", async () => {
      installFetch((url) => {
        if (url.includes("/exec")) {
          return jsonResponse({ success: true, jobId: "bg-cls", pid: 101, log: "/tmp/cls.log" });
        }
        if (url.includes("/my/api/pty/screen")) {
          return jsonResponse({ success: true, screen: "┌─┐\n│ │\n└─┘", live: false });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await enableBackground(container);
      await setCommand(container, "watch date");
      await clickRun(container);

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')).not.toBeNull();
      });
      const pre = container.querySelector('[data-testid="pty-screen"]') as HTMLElement;
      expect(pre.className).toContain("leading-none");
      expect(pre.className).toContain("whitespace-pre");
    });
    cleanIt({ withoutJsdom: true });
    await named("wraps wide terminal characters in 2ch cells so columns stay aligned", async () => {
      installFetch((url) => {
        if (url.includes("/exec")) {
          return jsonResponse({ success: true, jobId: "bg-wide", pid: 102, log: "/tmp/wide.log" });
        }
        if (url.includes("/my/api/pty/screen")) {
          return jsonResponse({ success: true, screen: "時間 A\n│", live: false });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await enableBackground(container);
      await setCommand(container, "watch date");
      await clickRun(container);

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')).not.toBeNull();
      });
      const pre = container.querySelector('[data-testid="pty-screen"]') as HTMLElement;
      const wideSpans = [...pre.querySelectorAll("span")].filter(
        (node) => node.className.includes("w-[2ch]"),
      );
      expect(wideSpans).toHaveLength(2);
      expect(wideSpans.map((node) => node.textContent).join("")).toBe("時間");
      // Text content (including newlines) is preserved around the wide spans.
      expect(pre.textContent).toBe("時間 A\n│");
    });
    cleanIt({ withoutJsdom: true });
    await named("keeps emoji ZWJ sequences and flags in a single 2ch cell", async () => {
      installFetch((url) => {
        if (url.includes("/exec")) {
          return jsonResponse({ success: true, jobId: "bg-emoji", pid: 103, log: "/tmp/emoji.log" });
        }
        if (url.includes("/my/api/pty/screen")) {
          return jsonResponse({ success: true, screen: "👨‍👩‍👧 🇯🇵", live: false });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await enableBackground(container);
      await setCommand(container, "watch date");
      await clickRun(container);

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')).not.toBeNull();
      });
      const pre = container.querySelector('[data-testid="pty-screen"]') as HTMLElement;
      const wideSpans = [...pre.querySelectorAll("span")].filter(
        (node) => node.className.includes("w-[2ch]"),
      );
      expect(wideSpans).toHaveLength(2);
      expect(wideSpans.map((node) => node.textContent)).toEqual(["👨‍👩‍👧", "🇯🇵"]);
      expect(pre.textContent).toBe("👨‍👩‍👧 🇯🇵");
    });
  });

  it("renders the live screen for a foreground job, keeps the final frame, and preserves the raw log", async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    installFetch((url) => {
      if (url.includes("/exec")) {
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/plain", "X-Job-Id": "fg-1", "X-Cwd": "/tmp/fg" },
        });
      }
      if (url.includes("/my/api/pty/screen")) {
        return streamClosed
          ? jsonResponse({ success: true, screen: "final-frame", live: false })
          : jsonResponse({ success: true, screen: "live-frame", live: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await setCommand(container, "spinner");
    await clickRun(container);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("live-frame");
    });
    expect(container.textContent).toContain("Live screen");

    // The server prefixes a sentinel byte so headers flush early; it must not
    // leak into the raw log. A zero-length read must not consume the one-shot
    // strip before the sentinel arrives.
    await act(() => {
      streamController!.enqueue(new Uint8Array([]));
    });
    await act(() => {
      streamController!.enqueue(new Uint8Array([0]));
    });
    await act(() => {
      streamController!.enqueue(new TextEncoder().encode("raw spinner line\n"));
    });
    streamClosed = true;
    await act(() => {
      streamController!.close();
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("final-frame");
    });
    expect(container.textContent).toContain("Final screen");

    const toggle = container.querySelector("#toggle-raw-log") as HTMLButtonElement;
    await act(() => { toggle.click(); });
    const raw = container.querySelector('[data-testid="pty-raw-log"]')?.textContent ?? "";
    expect(raw).toBe("raw spinner line\n");
  });

  it("the final frame is read exactly once when the run ends", async () => {
    await named("skips the exit re-read when a poll already delivered the final frame", async () => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let screenCalls = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      installFetch((url) => {
        if (url.includes("/exec")) {
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "text/plain", "X-Job-Id": "fg-final" },
          });
        }
        if (url.includes("/my/api/pty/screen")) {
          screenCalls += 1;
          return jsonResponse({ success: true, screen: "already-final", live: false });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await setCommand(container, "quick");
      await clickRun(container);

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("already-final");
      });
      expect(screenCalls).toBe(1);
      expectPollingStopped();

      await act(() => {
        streamController!.enqueue(new Uint8Array([0]));
      });
      await act(() => {
        streamController!.close();
      });

      // finishPolling reuses the final frame instead of issuing another request.
      expect(screenCalls).toBe(1);
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("already-final");
    });
    cleanIt({ withoutJsdom: true });
    await named("reads the final frame once the run ends, even while the server still says live", async () => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let streamClosed = false;
      let readsAfterClose = 0;
      const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
      installFetch((url) => {
        if (url.includes("/exec")) {
          return new Response(body, { status: 200, headers: { "Content-Type": "text/plain", "X-Job-Id": "fg-finish" } });
        }
        if (url.includes("/my/api/pty/screen")) {
          if (!streamClosed) return jsonResponse({ success: true, screen: "working", live: true });
          readsAfterClose += 1;
          return jsonResponse({ success: true, screen: "done-frame", live: true });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await setCommand(container, "build");
      await clickRun(container);
      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("working");
      });

      streamClosed = true;
      await act(() => { streamController!.close(); });

      // Only the finish read can mark a still-"live" frame as final.
      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("done-frame");
        expect(container.textContent).toContain("Final screen");
      });
      expectPollingStopped();
      expect(readsAfterClose).toBe(1);
    });
  });

  it("falls back to the raw stream when the screen endpoint is missing or keeps failing", async () => {
    await named("falls back to the raw stream when the screen endpoint is unavailable", async () => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      installFetch((url) => {
        if (url.includes("/exec")) {
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "text/plain", "X-Job-Id": "fg-old" },
          });
        }
        if (url.includes("/my/api/pty/screen")) {
          return new Response(JSON.stringify({ success: false, error: "not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await setCommand(container, "echo hi");
      await clickRun(container);

      await act(() => {
        streamController!.enqueue(new TextEncoder().encode("時間 15:59\n│"));
        streamController!.close();
      });

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-raw-fallback"]')?.textContent).toContain("時間 15:59");
      });
      const fallback = container.querySelector('[data-testid="pty-raw-fallback"]') as HTMLElement;
      expect(fallback.className).toContain("leading-none");
      expect(fallback.className).toContain("whitespace-pre");
      expect(fallback.className).not.toContain("whitespace-pre-wrap");
      const wideSpans = [...fallback.querySelectorAll("span")].filter(
        (node) => node.className.includes("w-[2ch]"),
      );
      expect(wideSpans).toHaveLength(2);
      expect(wideSpans.map((node) => node.textContent).join("")).toBe("時間");
      expect(fallback.textContent).toBe("時間 15:59\n│");
      expect(container.querySelector('[data-testid="pty-screen"]')).toBeNull();
    });
    cleanIt({ withoutJsdom: true });
    await named("falls back to the raw log after repeated screen errors while the run is still going", async () => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let screenCalls = 0;
      const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
      installFetch((url) => {
        if (url.includes("/exec")) {
          return new Response(body, { status: 200, headers: { "Content-Type": "text/plain", "X-Job-Id": "fg-errors" } });
        }
        if (url.includes("/my/api/pty/screen")) {
          screenCalls += 1;
          return new Response("boom", { status: 500 });
        }
        throw new Error(`unexpected fetch ${url}`);
      });

      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      const container = result.container as HTMLElement;
      await setCommand(container, "noisy");
      await clickRun(container);
      await act(() => { streamController!.enqueue(new TextEncoder().encode("raw progress 42%")); });

      await waitFor(() => {
        expect(container.querySelector('[data-testid="pty-raw-fallback"]')?.textContent).toBe("raw progress 42%");
      }, { timeout: 3000 });
      expect(screenCalls).toBe(3);
      expectPollingStopped();
      expect(container.querySelector('[data-testid="pty-screen"]')).toBeNull();
      await act(() => { streamController!.close(); });
    });
  });

  it("ignores an older run's finish reply once a newer run is showing", async () => {
    const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    let firstClosed = false;
    let releaseOldFinish: (r: Response) => void = () => {};
    const oldFinish = new Promise<Response>((resolve) => { releaseOldFinish = resolve; });
    let execCalls = 0;
    installFetch((url) => {
      if (url.includes("/exec")) {
        execCalls += 1;
        const body = new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/plain", "X-Job-Id": `run-${execCalls}` } });
      }
      if (url.includes("jobId=run-1")) {
        return firstClosed ? oldFinish : jsonResponse({ success: true, screen: "run-1-live", live: true });
      }
      if (url.includes("jobId=run-2")) return jsonResponse({ success: true, screen: "run-2-live", live: true });
      throw new Error(`unexpected fetch ${url}`);
    });

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await setCommand(container, "first");
    await clickRun(container);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("run-1-live");
    });

    firstClosed = true;
    await act(() => { streams[0]!.close(); });
    await waitFor(() => {
      expect((container.querySelector("#bash-run") as HTMLButtonElement).disabled).toBe(false);
    });

    await clickRun(container);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("run-2-live");
    });

    await act(async () => {
      releaseOldFinish(jsonResponse({ success: true, screen: "run-1-final", live: false }));
      await oldFinish;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("run-2-live");
    expect(container.textContent).toContain("Live screen");
  });

  it("retries a transient screen error instead of freezing the live view", async () => {
    let screenCalls = 0;
    installFetch((url) => {
      if (url.includes("/exec")) {
        return jsonResponse({ success: true, jobId: "bg-3", pid: 102, log: "/tmp/bg3.log" });
      }
      if (url.includes("/my/api/pty/screen")) {
        screenCalls += 1;
        if (screenCalls === 1) return new Response("boom", { status: 500 });
        return jsonResponse({ success: true, screen: "recovered-frame", live: false });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await enableBackground(container);
    await setCommand(container, "flaky");
    await clickRun(container);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("recovered-frame");
    });
    expect(container.textContent).toContain("Final screen");
  });

  it("clears screen polling on unmount", async () => {
    let screenCalls = 0;
    installFetch((url) => {
      if (url.includes("/exec")) {
        return jsonResponse({ success: true, jobId: "bg-2", pid: 101, log: "/tmp/bg2.log" });
      }
      if (url.includes("/my/api/pty/screen")) {
        screenCalls += 1;
        return jsonResponse({ success: true, screen: `frame-${screenCalls}`, live: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await enableBackground(container);
    await setCommand(container, "long-running");
    await clickRun(container);
    await waitFor(() => { expect(screenCalls).toBeGreaterThan(0); });

    cleanIt({ withoutJsdom: true });
    // Unmount ran the effect cleanup, which cleared the polling interval.
    expectPollingStopped();
  });
});

describe("ProjectExec Enter button", () => {
  async function startJob(inputBodies: Array<{ jobId: string; data: string }>): Promise<HTMLElement> {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/exec")) {
        return jsonResponse({ success: true, jobId: "bg-enter", pid: 102, log: "/tmp/bg-enter.log" });
      }
      if (url.includes("/my/api/pty/screen")) {
        return jsonResponse({ success: true, screen: "prompt> ", live: true });
      }
      if (url.includes("/my/api/pty/input")) {
        inputBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ success: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const result = render(React.createElement(ProjectExec, { name: "foo" }));
    const container = result.container as HTMLElement;
    await enableBackground(container);
    await setCommand(container, "claude");
    await clickRun(container);
    await waitFor(() => { expect(container.querySelector("#pty-enter")).not.toBeNull(); });
    return container;
  }

  it("Enter shows only while a job runs, and leads the key row", async () => {
    await named("is hidden until a job is running", async () => {
      installFetch(() => { throw new Error("no fetch expected"); });
      const result = render(React.createElement(ProjectExec, { name: "foo" }));
      expect((result.container as HTMLElement).querySelector("#pty-enter")).toBeNull();
    });
    cleanIt({ withoutJsdom: true });
    await named("is an accessible button that leads the key row, before Ctrl-C", async () => {
      const container = await startJob([]);
      const button = container.querySelector("#pty-enter") as HTMLButtonElement;
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("type")).toBe("button");
      expect(button.getAttribute("aria-label")).toBe("Send Enter key");
      expect(button.textContent).toBe("Enter");
      expect(button.previousElementSibling).toBeNull();
      expect(button.nextElementSibling?.id).toBe("pty-intr");
    });
  });

  it("row 1 is the input and Send; row 2 is the other seven key buttons", async () => {
    const container = await startJob([]);
    const field = container.querySelector("#pty-input") as HTMLInputElement;
    const row1 = field.parentElement as HTMLElement;
    expect(Array.from(row1.children).map((el) => el.id)).toEqual(["pty-input", "pty-send"]);
    // The input takes the remaining width and may shrink, so Send stays on the row at phone width.
    expect(field.className).toContain("flex-1");
    expect(field.className).toContain("min-w-0");
    expect(row1.className).not.toContain("flex-wrap");
    const row2 = row1.nextElementSibling as HTMLElement;
    expect(row2.className).toContain("flex-wrap");
    expect(Array.from(row2.children).map((el) => el.id)).toEqual([
      "pty-enter", "pty-intr", "pty-esc", "pty-left", "pty-up", "pty-down", "pty-right",
    ]);
  });

  const keyCases: Array<[string, string, string]> = [
    ["pty-enter", "Send Enter key", "\r"],
    ["pty-esc", "Send Esc key", "\u001b"],
    ["pty-up", "Send Up arrow", "\u001b[A"],
    ["pty-down", "Send Down arrow", "\u001b[B"],
    ["pty-right", "Send Right arrow", "\u001b[C"],
    ["pty-left", "Send Left arrow", "\u001b[D"],
  ];
  it("each key button sends its own sequence once, and keeps the typed text", async () => {
    for (const [id, label, data] of keyCases) await named(id, async () => {
      cleanIt({ withoutJsdom: true });
      const bodies: Array<{ jobId: string; data: string }> = [];
      const container = await startJob(bodies);
      const field = container.querySelector("#pty-input") as HTMLInputElement;
      const win = field.ownerDocument.defaultView as any;
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(() => {
        setter?.call(field, "draft");
        field.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      const button = container.querySelector("#" + id) as HTMLButtonElement;
      expect(button.getAttribute("type")).toBe("button");
      expect(button.getAttribute("aria-label")).toBe(label);
      expect(button.getAttribute("title")).toBe(label);
      await act(() => { button.click(); });
      await waitFor(() => { expect(bodies.length).toBe(1); });
      expect(bodies[0]).toEqual({ jobId: "bg-enter", data });
      expect((container.querySelector("#pty-input") as HTMLInputElement).value).toBe("draft");
    });
  });
});
