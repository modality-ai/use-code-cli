/**
 * Transport logic for the web terminal, kept free of DOM and xterm so it can
 * be unit-tested: cursor tracking, base64 frame decoding, input coalescing
 * (one POST per animation frame) and resize de-duplication.
 */

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

/**
 * Endpoints the terminal talks to. They live under /my/api (the /my/*
 * middleware is the authorization boundary), so a path built anywhere else
 * 404s instead of authenticating — keep every route name in one tested place.
 */
export const TERMINAL_PATHS = {
  stream: "/my/api/pty/stream",
  input: "/my/api/pty/input",
  resize: "/my/api/pty/resize",
} as const;

/** SSE URL for a job; `cursor` resumes output from the last frame received. */
export function terminalStreamUrl(jobId: string, cursor: number): string {
  return `${TERMINAL_PATHS.stream}?jobId=${encodeURIComponent(jobId)}&cursor=${cursor}`;
}

export interface FramePayload {
  cursor?: number;
  /** base64 of the raw PTY bytes. */
  data?: string;
  /** The server could not honor the cursor; the stream restarts from a full redraw. */
  reset?: boolean;
}

interface DecodedFrame {
  /** New cursor to request on reconnect; unchanged when the frame has none. */
  cursor: number;
  /** Raw PTY bytes, ready for terminal.write. */
  data: string;
  reset: boolean;
}

/** Tracks the stream cursor so a reconnect resumes where the last frame ended. */
export function createCursorTracker(start = 0) {
  let cursor = start;
  // Frames split the raw byte stream anywhere, including inside a multi-byte
  // UTF-8 character, so one streaming decoder carries the partial bytes over.
  let decoder = new TextDecoder();
  return {
    get value() {
      return cursor;
    },
    /** Apply a frame payload; a malformed cursor never moves us backwards. */
    apply(payload: FramePayload | null | undefined): DecodedFrame {
      const reset = payload?.reset === true;
      const next = Number(payload?.cursor);
      if (Number.isSafeInteger(next) && next >= 0) cursor = next;
      // A reset frame is the job's whole retained buffer, not a continuation:
      // the caller must clear the screen before writing it, and bytes pending
      // from the previous stream no longer belong to anything.
      if (reset) decoder = new TextDecoder();
      return { cursor, data: decoder.decode(base64Bytes(payload?.data), { stream: true }), reset };
    },
  };
}

function base64Bytes(data: string | undefined | null): Uint8Array {
  if (!data) return new Uint8Array(0);
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

/** The stream route reports a dead or unsupported job as `{error, statusCode}`. */
export function streamError(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const error = (payload as { error?: unknown }).error;
  return typeof error === "string" && error ? error : null;
}

/**
 * Coalesces keystrokes into one send per animation frame: a fast typist or a
 * paste produces a single POST instead of hundreds. `flush` is the frame hook
 * (requestAnimationFrame in the browser, a stub in tests). Returns a sink for
 * onData chunks plus a cancel for teardown.
 */
export function createInputCoalescer(
  send: (data: string) => void,
  flush: (cb: () => void) => number,
  cancel: (id: number) => void,
) {
  let pending = "";
  let scheduled: number | null = null;
  const drain = () => {
    scheduled = null;
    if (!pending) return;
    const data = pending;
    pending = "";
    send(data);
  };
  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      if (scheduled === null) scheduled = flush(drain);
    },
    /** Send whatever is buffered right now (e.g. before teardown). */
    flushNow() {
      if (scheduled !== null) {
        cancel(scheduled);
        scheduled = null;
      }
      drain();
    },
    dispose() {
      if (scheduled !== null) {
        cancel(scheduled);
        scheduled = null;
      }
      pending = "";
    },
  };
}

/**
 * De-duplicates resize posts: ResizeObserver fires repeatedly for the same
 * geometry, and only a real change is worth a POST.
 */
export function createResizeReporter(
  send: (cols: number, rows: number) => void,
  last: { cols: number; rows: number } | null = null,
) {
  let prev = last;
  return (cols: number, rows: number) => {
    const c = Math.floor(cols);
    const r = Math.floor(rows);
    if (c <= 0 || r <= 0) return false;
    if (prev && prev.cols === c && prev.rows === r) return false;
    prev = { cols: c, rows: r };
    send(c, r);
    return true;
  };
}
