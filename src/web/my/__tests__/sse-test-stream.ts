import { mock } from "bun:test";

/** Controllable SSE response body for client tests. */
export interface ControlledSseStream {
  response: Response;
  push: (payload: unknown) => void;
  pushRaw: (chunk: string) => void;
  close: () => void;
  fail: (error?: unknown) => void;
}

export function createSseStream(): ControlledSseStream {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    start(next) {
      controller = next;
    },
    cancel() {
      done = true;
    },
  });

  const pushRaw = (chunk: string) => {
    if (done || !controller) return;
    controller.enqueue(encoder.encode(chunk));
  };

  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    push(payload) {
      pushRaw(`data: ${JSON.stringify(payload)}\n\n`);
    },
    pushRaw,
    close() {
      if (done || !controller) return;
      done = true;
      controller.close();
    },
    fail(error = new Error("stream failed")) {
      if (done || !controller) return;
      done = true;
      controller.error(error);
    },
  };
}

export interface SseFetchCall {
  url: string;
  init?: RequestInit;
}

export interface SseTestSession {
  streams: ControlledSseStream[];
  fetchCalls: SseFetchCall[];
  current(): ControlledSseStream;
  /**
   * Record every call; serve `/events` (or every call when no handler is
   * given) with a fresh controllable stream, and delegate the rest.
   */
  fetchMock(handler?: (url: string, init?: RequestInit) => unknown): typeof fetch;
  reset(): void;
}

/** Shared harness for components that consume connectSseStream. */
export function createSseTestSession(): SseTestSession {
  const streams: ControlledSseStream[] = [];
  const fetchCalls: SseFetchCall[] = [];
  const nextResponse = () => {
    const stream = createSseStream();
    streams.push(stream);
    return stream.response;
  };
  return {
    streams,
    fetchCalls,
    current: () => streams[streams.length - 1]!,
    fetchMock(handler) {
      return mock(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ url: String(url), init });
        if (!handler || String(url).includes("/events")) return nextResponse();
        return handler(url, init);
      }) as unknown as typeof fetch;
    },
    reset() {
      streams.length = 0;
      fetchCalls.length = 0;
    },
  };
}
