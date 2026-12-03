import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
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
