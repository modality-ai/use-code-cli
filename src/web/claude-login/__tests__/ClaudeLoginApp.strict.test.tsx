import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import ClaudeLoginApp from "../ClaudeLoginApp.client";
import { LOGIN_BTN } from "../dom-ids";

/**
 * The app hydrates in <React.StrictMode> (tools/build-client.ts hydrateClient):
 * in a dev bundle the mount effect runs, is cleaned up, and runs again. The
 * effect wires the buttons with addEventListener, so its cleanup must remove
 * them, or one click would POST "start" twice (two login sessions).
 */
type Call = { url: string; method: string; body: any; signal?: AbortSignal | null };
let calls: Call[];
let originalFetch: typeof fetch;

beforeEach(() => {
  calls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined, signal: init?.signal });
    if (url.includes("?stream=")) {
      // An output stream that stays open until it is aborted.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body);
    }
    if (method === "POST") return Response.json({ success: true, sessionId: "s1" });
    return Response.json({ success: true, data: { loggedIn: false } });
  }) as typeof fetch;
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

const starts = () => calls.filter((c) => c.method === "POST" && c.body?.action === "start");

describe("ClaudeLoginApp under StrictMode", () => {
  it("one click on Login POSTs start exactly once (the first run's listeners are removed)", async () => {
    await act(async () => {
      render(<React.StrictMode><ClaudeLoginApp status={null} /></React.StrictMode>);
    });
    await act(async () => {
      (document.getElementById(LOGIN_BTN) as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(starts()).toHaveLength(1);
  });

  it("unmounting aborts the running login stream", async () => {
    await act(async () => {
      render(<React.StrictMode><ClaudeLoginApp status={null} /></React.StrictMode>);
    });
    await act(async () => {
      (document.getElementById(LOGIN_BTN) as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const stream = calls.find((c) => c.url.includes("?stream="));
    expect(stream?.signal?.aborted).toBe(false);
    cleanIt({ withoutJsdom: true });
    expect(stream?.signal?.aborted).toBe(true);
  });
});
