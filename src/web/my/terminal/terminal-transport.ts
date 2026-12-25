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

/**
 * How long after a real user event (key, paste, IME commit, mouse press) the
 * data xterm emits counts as that person's. xterm sends keys and pastes
 * synchronously and an IME commit on a zero-delay timer, so this only has to
 * outlast one task.
 */
export const USER_EVENT_WINDOW_MS = 100;

/** Focus-in/out reports xterm emits on its own when focus reporting (1004) is on. */
const FOCUS_REPORT = /^(?:\x1b\[[IO])+$/;
/** DEC private mode set/reset that names 1004 (alone or among others). */
const PRIVATE_MODE = /\x1b\[\?([\d;]+)([hl])/g;

/**
 * Decides which of xterm's onData payloads may reach the PTY.
 *
 * xterm answers terminal queries on its own (device attributes, cursor
 * position, OSC colours, focus reports). The stream replays the job's history
 * on every open, so without this gate an old query in that history is
 * answered again - into whatever program reads the PTY now. Rules:
 *  1. Nothing is sent until the person interacts (`userEvent`). Automatic
 *     replies never unlock the gate: only DOM input events do.
 *  2. While a replay chunk is being parsed (`beginReplay`/`endReplay` around
 *     its write), only data inside a user-event window is sent, so a reply to
 *     a replayed query is never sent, even after the person has typed.
 *  3. Focus reports are sent only when focus reporting was turned on by live
 *     output after the page opened; a 1004 mode left in the replayed history
 *     belongs to a program that may be long gone.
 * Pure: the caller passes the clock.
 */
export function createInputGate() {
  let armed = false;
  let userUntil = -Infinity;
  let replaying = 0;
  let liveFocusMode = false;
  return {
    /** A real input event happened at `now` (ms). */
    userEvent(now: number) {
      armed = true;
      userUntil = now + USER_EVENT_WINDOW_MS;
    },
    get armed() {
      return armed;
    },
    /** Bracket the write of a replayed chunk (the first frame of a connection, or a reset frame). */
    beginReplay() {
      replaying++;
    },
    endReplay() {
      replaying = Math.max(0, replaying - 1);
    },
    /** Live output about to be written: tracks whether it turned focus reporting on or off. */
    noteLiveOutput(data: string) {
      for (const m of data.matchAll(PRIVATE_MODE)) {
        if (m[1]!.split(";").includes("1004")) liveFocusMode = m[2] === "h";
      }
    },
    /** Whether this onData payload may be sent now. */
    allow(data: string, now: number): boolean {
      if (!data || !armed) return false;
      const byUser = now <= userUntil;
      if (replaying > 0 && !byUser) return false;
      if (FOCUS_REPORT.test(data)) return liveFocusMode;
      return true;
    },
  };
}
