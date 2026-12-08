/**
 * Browser SSE over POST.
 *
 * EventSource cannot POST, and Cloudflare Quick Tunnels buffer SSE sent over
 * GET. This reader keeps the same frame contract while using fetch + a
 * ReadableStream, with the reconnect/stop semantics the schedule viewers need.
 */
export interface SseStreamHandlers {
  onMessage: (data: unknown) => void;
  /** The response is a live stream (2xx with a body); fires on every (re)connect. */
  onOpen?: () => void;
  onParseError?: (error: Error) => void;
  /** HTTP 204: no stream exists yet. Stop; do not reconnect. */
  onNoContent?: () => void;
  /** Non-OK response (including 401): stop; do not spin. */
  onHttpError?: (error: Error) => void;
  /** The stream failed or ended; the reader reconnects on its own with backoff. */
  onDisconnect?: (error: Error) => void;
}

const MAX_RETRY_MS = 30_000;
const INITIAL_RETRY_MS = 1_000;
const RETRY_JITTER_MS = 250;
const FRAME_END = /\r?\n\r?\n/;

/** Overrides for the reconnect backoff; tests use them to avoid real delays. */
export interface SseRetryOptions {
  initialMs?: number;
  maxMs?: number;
  jitterMs?: number;
}

const toError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

/** Parse one SSE frame; returns undefined for comments/empty frames. */
function framePayload(frame: string): unknown | undefined {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  if (data.length === 0) return undefined;
  return JSON.parse(data.join("\n"));
}

/**
 * Open a POST SSE stream. Returns a close function that aborts the in-flight
 * request and cancels any reconnect timer.
 */
export function connectSseStream(
  url: string,
  handlers: SseStreamHandlers,
  retry: SseRetryOptions = {},
  /** Re-read on every (re)connect, so a resumable consumer can send the last
   *  cursor/offset it reached without tearing down and rebuilding the stream. */
  nextUrl?: () => string,
): () => void {
  let closed = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const initialRetryMs = retry.initialMs ?? INITIAL_RETRY_MS;
  let retryDelay = initialRetryMs;
  const maxRetryMs = retry.maxMs ?? MAX_RETRY_MS;
  const jitterMs = retry.jitterMs ?? RETRY_JITTER_MS;

  const scheduleReconnect = () => {
    if (closed) return;
    if (retryTimer) clearTimeout(retryTimer);
    const delay = retryDelay + Math.floor(Math.random() * jitterMs);
    retryTimer = setTimeout(connect, delay);
    retryDelay = Math.min(retryDelay * 2, maxRetryMs);
  };

  const handleFrame = (frame: string) => {
    let payload: unknown;
    try {
      payload = framePayload(frame);
    } catch (error) {
      handlers.onParseError?.(toError(error));
      return;
    }
    if (payload === undefined) return;
    // A live message proves the stream works; reset the backoff immediately.
    retryDelay = initialRetryMs;
    try {
      handlers.onMessage(payload);
    } catch {
      // A consumer exception must not read as a transport failure and spin
      // reconnects: backoff was just reset, so it would retry every second.
    }
  };

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    const signal = controller.signal;

    let response: Response;
    try {
      response = await fetch(nextUrl ? nextUrl() : url, {
        method: "POST",
        signal,
        credentials: "same-origin",
        headers: { Accept: "text/event-stream" },
      });
    } catch (error) {
      if (closed || signal.aborted) return;
      handlers.onDisconnect?.(toError(error));
      scheduleReconnect();
      return;
    }

    if (closed) return;
    if (response.status === 204) {
      void response.body?.cancel().catch(() => {});
      handlers.onNoContent?.();
      return;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      handlers.onHttpError?.(new Error(`HTTP ${response.status}`));
      return;
    }
    if (!response.body) {
      handlers.onDisconnect?.(new Error("SSE response has no body"));
      scheduleReconnect();
      return;
    }

    handlers.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let match = FRAME_END.exec(buffer);
        while (match) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          handleFrame(frame);
          match = FRAME_END.exec(buffer);
        }
      }
    } catch (error) {
      if (closed || signal.aborted) return;
      handlers.onDisconnect?.(toError(error));
      scheduleReconnect();
      return;
    }

    if (closed) return;
    handlers.onDisconnect?.(new Error("SSE stream ended"));
    scheduleReconnect();
  };

  void connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    controller?.abort();
  };
}
