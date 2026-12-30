import { useCallback, useEffect, useRef, useState } from "react";

/** How often to read the server-rendered PTY frame while a job is live. */
export const SCREEN_POLL_MS = 250;

/** A hung read must not pin the in-flight guard forever. */
const SCREEN_FETCH_TIMEOUT_MS = 3000;

/** Consecutive failures tolerated before giving up when no frame ever arrived. */
export const MAX_SCREEN_ERRORS = 3;

export interface PtyJobScreen {
  screen: string | null;
  screenLive: boolean;
  screenFailed: boolean;
  /** The last input error, cleared by the next successful send. */
  sendError: string | null;
  send: (data: string) => void;
  /**
   * Stops polling and reads the job's final frame once, unless a poll already
   * delivered it. A no-op when jobId is no longer the watched job.
   */
  finish: (jobId: string) => Promise<void>;
}

// Resolves `fetch` at call time and keeps one identity, so the default never
// restarts polling and a swapped global (tests) is still honoured.
const globalFetch = ((input, init) => fetch(input, init)) as typeof fetch;

// "gone" is final (job exited, buffer disposed); "error" is retryable.
export type ScreenRead = { kind: "frame"; screen: string; live: boolean } | { kind: "gone" } | { kind: "error" };

export async function readScreen(doFetch: typeof fetch, jobId: string): Promise<ScreenRead> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SCREEN_FETCH_TIMEOUT_MS);
  try {
    const r = await doFetch("/my/api/pty/screen?jobId=" + encodeURIComponent(jobId), { signal: controller.signal });
    if (r.status === 404 || r.status === 410) return { kind: "gone" };
    if (!r.ok) return { kind: "error" };
    const d = await r.json();
    if (typeof d?.screen !== "string") return { kind: "error" };
    return { kind: "frame", screen: d.screen, live: d.live === true };
  } catch {
    return { kind: "error" };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Polls one PTY job's rendered screen until it exits (live:false) or is gone,
 * and sends keystrokes to it. A null jobId does nothing.
 */
export function usePtyJobScreen(jobId: string | null, doFetch: typeof fetch = globalFetch): PtyJobScreen {
  const [screen, setScreen] = useState<string | null>(null);
  const [screenLive, setScreenLive] = useState(false);
  const [screenFailed, setScreenFailed] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Bumped whenever the watched job changes or unmounts, so a reply for an
  // older job (a poll or a finish read) is dropped.
  const genRef = useRef(0);
  const watchedRef = useRef<string | null>(null);
  const stopRef = useRef<() => void>(() => {});
  // Lets finish skip the extra read when a poll already saw live:false.
  const lastLiveRef = useRef<boolean | null>(null);
  // A fast job can end before its jobId effect commits; the effect then does
  // the finish read instead of starting to poll.
  const pendingFinishRef = useRef<string | null>(null);

  const readFinal = useCallback(async (id: string, gen: number) => {
    const result = await readScreen(doFetch, id);
    if (genRef.current !== gen) return;
    // A finished job may already be evicted server-side; the last polled
    // frame stays on screen in that case.
    if (result.kind === "frame") {
      lastLiveRef.current = result.live;
      setScreen(result.screen);
      setScreenFailed(false);
    } else {
      setScreenFailed(true);
    }
    setScreenLive(false);
  }, [doFetch]);

  useEffect(() => {
    const gen = ++genRef.current;
    watchedRef.current = jobId;
    lastLiveRef.current = null;
    setScreen(null);
    setScreenLive(false);
    setScreenFailed(false);
    setSendError(null);
    if (!jobId) return;
    const release = () => {
      if (genRef.current === gen) genRef.current += 1;
    };
    if (pendingFinishRef.current === jobId) {
      pendingFinishRef.current = null;
      void readFinal(jobId, gen);
      return release;
    }
    let stopped = false;
    let inFlight = false;
    let gotFrame = false;
    let errors = 0;
    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };
    stopRef.current = stop;
    const tick = async () => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const result = await readScreen(doFetch, jobId);
        if (stopped) return;
        if (result.kind === "gone") {
          setScreenFailed(true);
          setScreenLive(false);
          stop();
          return;
        }
        if (result.kind === "error") {
          // A transient failure must not freeze the live view; give up only
          // when every attempt has failed and no frame ever arrived.
          if (gotFrame) return;
          errors += 1;
          if (errors >= MAX_SCREEN_ERRORS) {
            setScreenFailed(true);
            setScreenLive(false);
            stop();
          }
          return;
        }
        gotFrame = true;
        errors = 0;
        lastLiveRef.current = result.live;
        setScreen(result.screen);
        setScreenFailed(false);
        setScreenLive(result.live);
        if (!result.live) stop();
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => { void tick(); }, SCREEN_POLL_MS);
    void tick();
    return () => {
      stop();
      release();
    };
  }, [jobId, doFetch, readFinal]);

  const finish = useCallback(async (id: string) => {
    if (watchedRef.current !== id) {
      pendingFinishRef.current = id;
      return;
    }
    stopRef.current();
    if (lastLiveRef.current === false) {
      setScreenLive(false);
      return;
    }
    await readFinal(id, genRef.current);
  }, [readFinal]);

  const send = useCallback((data: string) => {
    if (!jobId) return;
    void (async () => {
      try {
        const r = await doFetch("/my/api/pty/input", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jobId, data }),
        });
        setSendError(r.ok ? null : "failed to send input (" + r.status + ")");
      } catch (e) {
        setSendError(String(e));
      }
    })();
  }, [jobId, doFetch]);

  return { screen, screenLive, screenFailed, sendError, send, finish };
}
