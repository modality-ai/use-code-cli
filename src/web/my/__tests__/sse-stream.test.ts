import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { SSE_ROTATE_COMMENT } from "../../../config/constants";
import { connectSseStream } from "../sse-stream";
import { createSseStream, type ControlledSseStream } from "./sse-test-stream";

let streams: ControlledSseStream[] = [];
let closes: Array<() => void> = [];
let originalFetch: typeof fetch;

const nextStream = () => {
  const stream = createSseStream();
  streams.push(stream);
  return stream;
};

/** Poll until the observable effect appears; avoids fixed real-time sleeps. */
const waitFor = async (label: string, condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

beforeEach(() => {
  streams = [];
  closes = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  for (const close of closes) close();
  globalThis.fetch = originalFetch;
});

describe("connectSseStream", () => {
  it("POSTs with SSE headers and same-origin credentials", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return nextStream().response;
    }) as any;

    closes.push(connectSseStream("/events", { onMessage: () => {} }));
    await waitFor("fetch call", () => calls.length === 1);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(new Headers(calls[0]?.init?.headers).get("Accept")).toBe(
      "text/event-stream",
    );
  });

  it("parses multiple frames in one chunk and frames split across chunks", async () => {
    const messages: unknown[] = [];
    globalThis.fetch = mock(async () => nextStream().response) as any;

    closes.push(
      connectSseStream("/events", { onMessage: (data) => messages.push(data) }),
    );
    await waitFor("stream open", () => streams.length === 1);

    streams[0]!.pushRaw('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n"');
    await waitFor("two frames parsed", () => messages.length === 2);
    streams[0]!.pushRaw(':3}\n\n');
    await waitFor("split frame parsed", () => messages.length === 3);

    expect(messages).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("ignores comments and reports malformed JSON without killing the stream", async () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    globalThis.fetch = mock(async () => nextStream().response) as any;

    closes.push(
      connectSseStream("/events", {
        onMessage: (data) => messages.push(data),
        onParseError: (error) => errors.push(error),
      }),
    );
    await waitFor("stream open", () => streams.length === 1);

    streams[0]!.pushRaw(": keep-alive\n\n");
    streams[0]!.pushRaw("data: not-json\n\n");
    streams[0]!.pushRaw('data: {"ok":true}\n\n');
    await waitFor("frames handled", () => messages.length === 1 && errors.length === 1);

    expect(messages).toEqual([{ ok: true }]);
    expect(errors).toHaveLength(1);
  });

  it("stops on HTTP 204 without reconnecting", async () => {
    let calls = 0;
    let noContent = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return new Response(null, { status: 204 });
    }) as any;

    closes.push(
      connectSseStream("/events", {
        onMessage: () => {},
        onNoContent: () => { noContent++; },
      }),
    );
    await waitFor("204 handled", () => noContent === 1);

    expect(calls).toBe(1);
  });

  it("stops on a non-OK response without reconnecting", async () => {
    let calls = 0;
    const errors: Error[] = [];
    globalThis.fetch = mock(async () => {
      calls++;
      return new Response("unauthorized", { status: 401 });
    }) as any;

    closes.push(
      connectSseStream("/events", {
        onMessage: () => {},
        onHttpError: (error) => errors.push(error),
      }),
    );
    await waitFor("401 handled", () => errors.length === 1);

    expect(calls).toBe(1);
    expect(errors[0]?.message).toBe("HTTP 401");
  });

  it("reports a disconnect and reconnects after the stream fails", async () => {
    globalThis.fetch = mock(async () => nextStream().response) as any;
    const disconnects: Error[] = [];

    closes.push(
      connectSseStream(
        "/events",
        {
          onMessage: () => {},
          onDisconnect: (error) => disconnects.push(error),
        },
        { initialMs: 1, jitterMs: 0 },
      ),
    );
    await waitFor("stream open", () => streams.length === 1);
    streams[0]!.fail();
    await waitFor("reconnect", () => disconnects.length === 1 && streams.length > 1);

    expect(disconnects).toHaveLength(1);
    expect(streams.length).toBeGreaterThan(1);
  });

  it("fires onOpen only once a stream is live, and again on each reconnect", async () => {
    const events: string[] = [];
    let call = 0;
    globalThis.fetch = mock(async () => {
      call += 1;
      // First attempt fails at the network layer: that is not an open stream.
      if (call === 1) throw new Error("offline");
      return nextStream().response;
    }) as any;

    closes.push(
      connectSseStream(
        "/events",
        {
          onMessage: () => {},
          onOpen: () => events.push("open"),
          onDisconnect: () => events.push("disconnect"),
        },
        { initialMs: 1, jitterMs: 0 },
      ),
    );
    await waitFor("first open", () => events.includes("open"));
    expect(events).toEqual(["disconnect", "open"]);

    streams[0]!.fail();
    await waitFor("second open", () => events.filter((e) => e === "open").length === 2);
    expect(events).toEqual(["disconnect", "open", "disconnect", "open"]);
  });

  it("reconnects silently when the server hands the stream over", async () => {
    const events: string[] = [];
    const messages: unknown[] = [];
    globalThis.fetch = mock(async () => nextStream().response) as any;

    closes.push(
      connectSseStream(
        "/events",
        {
          onMessage: (data) => messages.push(data),
          onOpen: () => events.push("open"),
          onDisconnect: () => events.push("disconnect"),
        },
        { initialMs: 1, jitterMs: 0 },
      ),
    );
    await waitFor("first open", () => streams.length === 1);

    // The server's planned end: the rotate comment, then the body closes.
    streams[0]!.pushRaw(`${SSE_ROTATE_COMMENT}\n\n`);
    streams[0]!.close();
    await waitFor("second open", () => streams.length === 2);

    // A hand-off, not a failure: no disconnect reported, and the comment is
    // not delivered as a message.
    expect(events).toEqual(["open", "open"]);
    expect(messages).toEqual([]);

    // The replacement stream is a working one.
    streams[1]!.push({ n: 1 });
    await waitFor("message on the new stream", () => messages.length === 1);
    expect(messages).toEqual([{ n: 1 }]);
  });

  it("does not fire onOpen for a non-OK response", async () => {
    let opened = 0;
    let httpErrors = 0;
    globalThis.fetch = mock(async () => new Response("nope", { status: 500 })) as any;
    closes.push(
      connectSseStream("/events", {
        onMessage: () => {},
        onOpen: () => { opened += 1; },
        onHttpError: () => { httpErrors += 1; },
      }),
    );
    await waitFor("http error", () => httpErrors === 1);
    expect(opened).toBe(0);
  });

  it("re-reads nextUrl on reconnect so a resumable consumer sends its cursor", async () => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: string) => {
      urls.push(String(url));
      return nextStream().response;
    }) as any;
    let cursor = 0;

    closes.push(
      connectSseStream(
        "/events?cursor=0",
        { onMessage: () => {}, onDisconnect: () => {} },
        { initialMs: 1, jitterMs: 0 },
        () => `/events?cursor=${cursor}`,
      ),
    );
    await waitFor("stream open", () => streams.length === 1);
    cursor = 12;
    streams[0]!.fail();
    await waitFor("reconnect", () => streams.length > 1);

    expect(urls[0]).toBe("/events?cursor=0");
    expect(urls[1]).toBe("/events?cursor=12");
  });

  it("resets backoff to the configured initial delay after a message", async () => {
    globalThis.fetch = mock(async () => nextStream().response) as any;
    const messages: unknown[] = [];

    closes.push(
      connectSseStream(
        "/events",
        { onMessage: (data) => messages.push(data) },
        { initialMs: 1, jitterMs: 0 },
      ),
    );
    await waitFor("stream open", () => streams.length === 1);
    streams[0]!.pushRaw('data: {"n":1}\n\n');
    await waitFor("message parsed", () => messages.length === 1);

    // A reset to the default 1000ms backoff would blow this deadline.
    const failedAt = Date.now();
    streams[0]!.fail();
    await waitFor("reconnect", () => streams.length > 1);
    expect(Date.now() - failedAt).toBeLessThan(500);
  });

  it("aborts the in-flight request when closed", async () => {
    let signal: AbortSignal | undefined;
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return nextStream().response;
    }) as any;

    const close = connectSseStream("/events", { onMessage: () => {} });
    await waitFor("request started", () => signal !== undefined);
    expect(signal?.aborted).toBe(false);

    close();
    expect(signal?.aborted).toBe(true);
  });
});

/** Minimal document/window stand-ins for the page-lifecycle hooks. */
function fakeLifecycle(initial: "visible" | "hidden" = "visible") {
  const doc = Object.assign(new EventTarget(), { visibilityState: initial as string });
  const win = new EventTarget();
  return {
    lifecycle: { doc, win },
    setVisibility(state: "visible" | "hidden") {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    fire(type: string) {
      win.dispatchEvent(new Event(type));
    },
  };
}

describe("connectSseStream page lifecycle (connection budget)", () => {
  const trackSignals = () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return nextStream().response;
    }) as any;
    return signals;
  };

  it("releases the socket while the tab is hidden and reopens on visible, without onDisconnect", async () => {
    const signals = trackSignals();
    const page = fakeLifecycle();
    const disconnects: Error[] = [];
    let opens = 0;
    closes.push(
      connectSseStream(
        "/events",
        { onMessage: () => {}, onOpen: () => opens++, onDisconnect: (e) => disconnects.push(e) },
        { initialMs: 1, jitterMs: 0, lifecycle: page.lifecycle },
      ),
    );
    await waitFor("open", () => opens === 1);

    page.setVisibility("hidden");
    expect(signals[0]?.aborted).toBe(true);
    // No reconnect while hidden, even past the retry delay.
    await new Promise((r) => setTimeout(r, 20));
    expect(signals).toHaveLength(1);

    page.setVisibility("visible");
    await waitFor("reopen", () => opens === 2);
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    expect(disconnects).toHaveLength(0);
  });

  it("does not connect a tab opened in the background until it is shown", async () => {
    const signals = trackSignals();
    const page = fakeLifecycle("hidden");
    closes.push(connectSseStream("/events", { onMessage: () => {} }, { lifecycle: page.lifecycle }));
    await new Promise((r) => setTimeout(r, 10));
    expect(signals).toHaveLength(0);

    page.setVisibility("visible");
    await waitFor("connect on show", () => signals.length === 1);
  });

  it("drops the stream on beforeunload and reopens if the page stays", async () => {
    const signals = trackSignals();
    const page = fakeLifecycle();
    closes.push(
      connectSseStream("/events", { onMessage: () => {} }, { lifecycle: page.lifecycle, leaveResumeMs: 15 }),
    );
    await waitFor("connect", () => signals.length === 1);

    page.fire("beforeunload");
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(1);
    // Navigation cancelled: the page is still here, so the stream comes back.
    await waitFor("resume after cancelled leave", () => signals.length === 2);
  });

  it("drops on pagehide and reopens on pageshow (back/forward cache)", async () => {
    const signals = trackSignals();
    const page = fakeLifecycle();
    closes.push(connectSseStream("/events", { onMessage: () => {} }, { lifecycle: page.lifecycle }));
    await waitFor("connect", () => signals.length === 1);

    page.fire("pagehide");
    expect(signals[0]?.aborted).toBe(true);
    page.fire("pageshow");
    await waitFor("reopen", () => signals.length === 2);
  });

  it("removes its listeners on close", async () => {
    const signals = trackSignals();
    const page = fakeLifecycle();
    const close = connectSseStream("/events", { onMessage: () => {} }, { lifecycle: page.lifecycle });
    await waitFor("connect", () => signals.length === 1);
    close();

    page.setVisibility("hidden");
    page.setVisibility("visible");
    page.fire("pageshow");
    await new Promise((r) => setTimeout(r, 10));
    expect(signals).toHaveLength(1);
  });
});
