/**
 * Browser SSE over POST.
 *
 * EventSource cannot POST, and Cloudflare Quick Tunnels buffer SSE sent over
 * GET. This reader keeps the same frame contract while using fetch + a
 * ReadableStream, with the reconnect/stop semantics the schedule viewers need.
 */
import { SSE_ROTATE_COMMENT } from "../../config/constants";

export interface SseStreamHandlers {
  onMessage: (data: unknown) => void;
  /** The response is a live stream (2xx with a body); fires on every (re)connect. */
  onOpen?: () => void;
  onParseError?: (error: Error) => void;
  /** HTTP 204: no stream exists yet. Stop; do not reconnect. */
  onNoContent?: () => void;
  /** Non-OK response (including 401), but not a gateway's: stop; do not spin. */
  onHttpError?: (error: Error) => void;
  /** The stream failed or ended, or a gateway could not reach the server; the reader reconnects on its own with backoff. */
  onDisconnect?: (error: Error) => void;
}

const MAX_RETRY_MS = 30_000;
const INITIAL_RETRY_MS = 1_000;
const RETRY_JITTER_MS = 250;
const FRAME_END = /\r?\n\r?\n/;

/**
 * What a proxy or the Cloudflare tunnel answers while our server is away, say
 * for a restart: 502 to 504, and Cloudflare's own 520 to 530. No stream route
 * of ours answers a request with these.
 */
const isGatewayDown = (status: number): boolean => (status >= 502 && status <= 504) || (status >= 520 && status <= 530);

/**
 * After `beforeunload` drops the stream, reopen it this long later in case the
 * navigation never happened (cancelled, download link). A real navigation
 * discards the page and this timer with it.
 */
const LEAVE_RESUME_MS = 3_000;

type Listenable = {
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
};

/** Page lifecycle sources; default to the browser globals, injectable in tests. */
interface SseLifecycle {
  doc?: (Listenable & { visibilityState?: string }) | null;
  win?: Listenable | null;
}

/** Overrides for the reconnect backoff; tests use them to avoid real delays. */
export interface SseRetryOptions {
  initialMs?: number;
  maxMs?: number;
  jitterMs?: number;
  /** Page lifecycle hooks (tests only; defaults to document/window). */
  lifecycle?: SseLifecycle;
  /** Override for LEAVE_RESUME_MS (tests only). */
  leaveResumeMs?: number;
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
 *
 * Browsers allow only 6 HTTP/1.1 connections per origin, shared by every tab,
 * and each live stream pins one. So the stream lets go of its socket when it
 * is not needed, without reporting a disconnect:
 *  - while the tab is hidden (reopened on visible; the server sends a full
 *    snapshot on connect, so nothing is missed);
 *  - as soon as the page starts leaving (`beforeunload`), so the next page's
 *    HTML and its own stream do not queue behind this one.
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
  const leaveResumeMs = retry.leaveResumeMs ?? LEAVE_RESUME_MS;
  const doc = retry.lifecycle
    ? (retry.lifecycle.doc ?? null)
    : typeof document !== "undefined"
      ? document
      : null;
  const win = retry.lifecycle
    ? (retry.lifecycle.win ?? null)
    : typeof window !== "undefined"
      ? window
      : null;
  const hidden = () => doc?.visibilityState === "hidden";
  /** Socket released on purpose (hidden/leaving); not a failure. */
  let paused = false;
  let leaveTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (closed || paused) return;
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
    if (closed || paused) return;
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
      const error = new Error(`HTTP ${response.status}`);
      if (isGatewayDown(response.status)) {
        handlers.onDisconnect?.(error);
        scheduleReconnect();
      } else handlers.onHttpError?.(error);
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
    // The server announced it is ending this stream on purpose, so the end
    // that follows is a hand-off, not a failure.
    let rotating = false;

    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let match = FRAME_END.exec(buffer);
        while (match) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          if (frame.trim() === SSE_ROTATE_COMMENT) rotating = true;
          else handleFrame(frame);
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
    if (rotating) {
      // Straight back on, with no disconnect reported: the next connect
      // re-sends a full snapshot, so nothing was missed.
      connect();
      return;
    }
    handlers.onDisconnect?.(new Error("SSE stream ended"));
    scheduleReconnect();
  };

  const pause = () => {
    if (closed) return;
    paused = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    // The aborted read returns quietly (signal.aborted): no onDisconnect.
    controller?.abort();
    controller = null;
  };

  const resume = () => {
    if (leaveTimer) clearTimeout(leaveTimer);
    leaveTimer = null;
    if (closed || !paused || hidden()) return;
    paused = false;
    retryDelay = initialRetryMs;
    void connect();
  };

  const onVisibility = () => (hidden() ? pause() : resume());
  const onLeave = () => {
    pause();
    if (leaveTimer) clearTimeout(leaveTimer);
    leaveTimer = setTimeout(resume, leaveResumeMs);
  };

  doc?.addEventListener("visibilitychange", onVisibility);
  win?.addEventListener("beforeunload", onLeave);
  win?.addEventListener("pagehide", pause);
  // Restored from the back/forward cache: reopen.
  win?.addEventListener("pageshow", resume);

  // A tab opened in the background waits until it is shown.
  if (hidden()) paused = true;
  else void connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (leaveTimer) clearTimeout(leaveTimer);
    doc?.removeEventListener("visibilitychange", onVisibility);
    win?.removeEventListener("beforeunload", onLeave);
    win?.removeEventListener("pagehide", pause);
    win?.removeEventListener("pageshow", resume);
    controller?.abort();
  };
}
