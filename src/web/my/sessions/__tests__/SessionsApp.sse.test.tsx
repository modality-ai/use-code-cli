import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { render, act, cleanIt } from "reshow-unit";
import React from "react";
import SessionsApp from "../SessionsApp.client";
import { createSseTestSession } from "../../__tests__/sse-test-stream";

const sse = createSseTestSession();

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
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

describe("SessionsApp SSE transport", () => {
  it("stops without reconnecting on HTTP 204", async () => {
    let eventCalls = 0;
    globalThis.fetch = mock(async (url: string) => {
      if (String(url).includes("/events")) {
        eventCalls++;
        return new Response(null, { status: 204 });
      }
      return { json: async () => ({}) } as any;
    }) as unknown as typeof fetch;
    render(<SessionsApp initial={[]} />);
    await act(() => {}, 10);
    expect(eventCalls).toBe(1);
    await act(() => {}, 50);
    expect(eventCalls).toBe(1);
  });

  it("aborts the in-flight request on unmount", async () => {
    render(<SessionsApp initial={[]} />);
    await act(() => {}, 10);
    const signal = sse.fetchCalls[0]?.init?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    cleanIt({ withoutJsdom: true });
    expect(signal?.aborted).toBe(true);
  });

  it("reconnects after a stream failure", async () => {
    render(<SessionsApp initial={[]} />);
    await act();
    expect(sse.streams).toHaveLength(1);
    sse.current().fail();
    await act(() => {}, 1400);
    expect(sse.streams.length).toBeGreaterThan(1);
  });
});
