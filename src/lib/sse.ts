import { watch, type FSWatcher } from "node:fs";
import { SSE_MAX_STREAM_MS, SSE_ROTATE_COMMENT } from "../config/constants";
import { requestAcceptsGzip, streamSink } from "./web/gzip";

/** MIME/headers for every SSE response produced here. */
export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
};

interface SsePushOptions {
  /** Build the payload to push (called once on connect, then on every change). */
  payload: () => Promise<unknown> | unknown;
  /** Asked after each payload: messages to write after it, each as its own event. An undefined payload is not written. */
  extra?: () => unknown[] | Promise<unknown[]>;
  /** Directories to watch for filesystem changes (transcript/session write bursts). */
  watchDirs?: string[];
  /** Optional per-event filter: the changed filename (null when the platform
   *  does not report it) and the watched directory the event came from. */
  watchFilter?: (filename: string | null, dir: string) => boolean;
  /** Return true when nothing changed since the last push (skips the work entirely). */
  unchanged?: (source?: string) => boolean;
  /** Minimum ms between full pushes; writes arriving sooner coalesce into one trailing push. */
  minIntervalMs?: number;
  /** Debounce window for write bursts (default 300ms). */
  debounceMs?: number;
  /** Polling interval (ms) to re-push even without filesystem events. 0 disables. */
  pollIntervalMs?: number;
  /** Checked after each payload build: true ends the stream instead of
   *  writing, so a reconnecting client gets a fresh connect (new source). */
  ended?: () => boolean;
  /** Checked after each write: true closes the stream, as nothing more will come. */
  done?: () => boolean;
  /** Called once when the stream is over, for whatever reason. */
  onClose?: () => void;
}

/**
 * Build a Server-Sent-Events Response that pushes a payload on connect and
 * re-pushes whenever the watched directories change on disk.
 *
 * Shared by /api/session/events and /api/sessions/events: initial push,
 * directory watching, burst debounce, skip-unchanged, rate cap with a
 * trailing catch-up push, and abort cleanup — all in one place.
 */
export function sseResponse(request: Request, options: SsePushOptions): Response {
  const { payload, watchDirs = [], watchFilter, unchanged, minIntervalMs = 0, debounceMs = 300, pollIntervalMs = 0, ended, extra, done, onClose } = options;
  const pollMs = Math.max(0, pollIntervalMs);
  // The connect snapshot is the whole transcript (hundreds of KB of JSON);
  // gzip it when the client allows. Every event is flushed on its own, so live
  // pushes are not held back by the compressor.
  const gzip = requestAcceptsGzip(request);

  let closed = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  let lastPush = 0;
  let poll: ReturnType<typeof setInterval> | null = null;
  let lifetime: ReturnType<typeof setTimeout> | null = null;
  let closeStream: (() => void) | null = null;
  const watchers: FSWatcher[] = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (debounce) clearTimeout(debounce);
    if (trailing) clearTimeout(trailing);
    if (poll) clearInterval(poll);
    if (lifetime) clearTimeout(lifetime);
    for (const w of watchers) w.close();
    request.signal.removeEventListener("abort", cleanup);
    try { closeStream?.(); } catch { /* already closed */ }
    onClose?.();
  };

  const stream = new ReadableStream({
    start(controller) {
      const sink = streamSink(controller, gzip);
      closeStream = sink.close;

      const doPush = async (source = "initial") => {
        if (closed) return;
        if (unchanged?.(source)) return;
        // Rate-limited: schedule exactly one trailing push instead of piling up.
        const wait = Math.max(0, lastPush + minIntervalMs - Date.now());
        if (wait > 0) {
          if (!trailing) {
            trailing = setTimeout(() => { trailing = null; doPush(source); }, wait);
          }
          return;
        }
        lastPush = Date.now();
        try {
          const body = await payload();
          if (closed) return;
          if (ended?.()) {
            cleanup();
            return;
          }
          // Awaited only if it has to be: a push that waits here could lose its messages to one that closes.
          const asked = extra?.() ?? [];
          const more = asked instanceof Promise ? await asked : asked;
          if (closed) return;
          for (const message of [...(body === undefined ? [] : [body]), ...more]) sink.write(`data: ${JSON.stringify(message)}\n\n`);
          if (done?.()) cleanup();
        } catch {
          // payload raced with a write (transcript rebuild mid-read); next event retries
        }
      };

      const schedule = (source: string) => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => doPush(source), debounceMs);
      };

      // An already-aborted request must never start watches or timers.
      if (request.signal.aborted) {
        cleanup();
        return;
      }
      request.signal.addEventListener("abort", cleanup, { once: true });

      for (const dir of watchDirs) {
        if (closed) break;
        try {
          const w = watch(dir, (_event: string | null, filename: string | null) => {
            if (!watchFilter || watchFilter(filename, dir)) schedule("watch");
          });
          watchers.push(w);
        } catch {
          // fs.watch unavailable for this dir: clients keep the initial snapshot
        }
      }

      if (pollMs > 0 && !closed) {
        poll = setInterval(() => { if (!closed) schedule("poll"); }, pollMs);
      }

      // Hand the client over to a fresh stream before this one can outlive it
      // (see SSE_MAX_STREAM_MS): a reader that is still there reconnects and
      // loses nothing (every connect re-sends a full snapshot), and one that
      // left takes its watchers, timers and transcript with it. Unref'd so it
      // never keeps a process alive on its own.
      if (!closed) {
        lifetime = setTimeout(() => {
          if (closed) return;
          try { sink.write(`${SSE_ROTATE_COMMENT}\n\n`); } catch { /* client went away */ }
          cleanup();
        }, SSE_MAX_STREAM_MS);
        lifetime.unref?.();
      }

      if (!closed) doPush();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: gzip ? { ...SSE_HEADERS, "Content-Encoding": "gzip", "Vary": "accept-encoding" } : SSE_HEADERS,
  });
}
