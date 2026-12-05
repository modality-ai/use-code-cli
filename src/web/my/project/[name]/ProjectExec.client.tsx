"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { stripAnsi } from "modality-cli-kit/strip-ansi";
import { isWideChar } from "../../../../lib/wide-char";
import { stripPtyStreamSentinel } from "../../../../lib/pty-stream";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Zero-width parts must not widen a cluster: combining marks, ZWJ, and
// variation selectors are absorbed by the glyph they follow.
function isZeroWidthGlyph(ch: string): boolean {
  if (/^\p{M}$/u.test(ch)) return true;
  const codePoint = ch.codePointAt(0);
  return codePoint === 0x200d || codePoint === 0xfe0e || codePoint === 0xfe0f;
}

function graphemeWidth(cluster: string): number {
  let width = 0;
  for (const ch of cluster) {
    if (isZeroWidthGlyph(ch)) continue;
    width += isWideChar(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return width;
}

/**
 * Render terminal text so each wide (2-cell) glyph reserves a 2ch box.
 * Without this the browser draws CJK/emoji at ~1em while the terminal reserved
 * two cells, so every following column drifts by the shortfall.
 *
 * Iterating clusters keeps emoji ZWJ sequences, flags, and base+combining-mark
 * pairs in one cell box; splitting per code point would tear the glyph apart.
 */
function renderScreenNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let run = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (graphemeWidth(segment) >= 2) {
      if (run) {
        nodes.push(run);
        run = "";
      }
      nodes.push(
        <span key={nodes.length} className="inline-block w-[2ch] text-center">
          {segment}
        </span>,
      );
    } else {
      run += segment;
    }
  }
  if (run) nodes.push(run);
  return nodes;
}

export interface ProjectExecProps {
  name?: string;
}

/** How often to read the server-rendered PTY frame while a job is live. */
const SCREEN_POLL_MS = 250;

/** A hung read must not pin the in-flight guard forever. */
const SCREEN_FETCH_TIMEOUT_MS = 3000;

/** Consecutive transient failures tolerated before the raw log takes over. */
const MAX_SCREEN_ERRORS = 3;

// "gone" is final (job exited, buffer disposed); "error" is retryable.
type ScreenRead =
  | { kind: "frame"; screen: string; live: boolean }
  | { kind: "gone" }
  | { kind: "error" };

export default function ProjectExec({ name = "" }: ProjectExecProps) {

  const [command, setCommand] = useState("");
  // Raw PTY bytes are still drained into `output` so no history is lost; the
  // live view renders the server's rendered screen frame instead.
  const [output, setOutput] = useState<string | null>(null);
  const [screen, setScreen] = useState<string | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const [screenLive, setScreenLive] = useState(false);
  const [screenFailed, setScreenFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [cwd, setCwd] = useState<string | null>(null);
  const [inBackground, setInBackground] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [stdin, setStdin] = useState("");

  const mountedRef = useRef(true);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bumped on every stop so an in-flight tick from an older poll is ignored.
  const pollGenRef = useRef(0);
  const screenInFlightRef = useRef(false);
  const runSeqRef = useRef(0);
  // Last frame a poll delivered, so the exit read can be skipped when it was
  // already the final frame (avoids a redundant request and its 404).
  const lastScreenRef = useRef<{ screen: string; live: boolean } | null>(null);

  function stopPolling(): void {
    pollGenRef.current += 1;
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    screenInFlightRef.current = false;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function readScreen(id: string): Promise<ScreenRead> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SCREEN_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch("/my/api/pty/screen?jobId=" + encodeURIComponent(id), {
        signal: controller.signal,
      });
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

  function startPolling(id: string): void {
    stopPolling();
    const gen = pollGenRef.current;
    const isCurrent = () => mountedRef.current && pollGenRef.current === gen;
    let gotFrame = false;
    let consecutiveErrors = 0;
    const tick = async () => {
      if (!isCurrent() || screenInFlightRef.current) return;
      screenInFlightRef.current = true;
      try {
        const result = await readScreen(id);
        if (!isCurrent()) return;
        if (result.kind === "gone") {
          // Buffer disposed on exit: keep the last frame and let the raw log
          // stand in if we never got one.
          setScreenFailed(true);
          setScreenLive(false);
          stopPolling();
          return;
        }
        if (result.kind === "error") {
          // A transient failure must not freeze the live view; give up only
          // when every attempt has failed and no frame ever arrived.
          if (gotFrame) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_SCREEN_ERRORS) {
            setScreenFailed(true);
            setScreenLive(false);
            stopPolling();
          }
          return;
        }
        gotFrame = true;
        consecutiveErrors = 0;
        lastScreenRef.current = { screen: result.screen, live: result.live };
        setScreen(result.screen);
        setScreenFailed(false);
        setScreenLive(result.live);
        if (!result.live) stopPolling();
      } finally {
        if (isCurrent()) screenInFlightRef.current = false;
      }
    };
    void tick();
    pollRef.current = setInterval(() => { void tick(); }, SCREEN_POLL_MS);
  }

  async function finishPolling(id: string, runToken: number): Promise<void> {
    stopPolling();
    if (!mountedRef.current || runSeqRef.current !== runToken) return;
    // A poll that already saw live:false holds the final frame; re-reading can
    // only race eviction and add a redundant 404.
    if (lastScreenRef.current !== null && lastScreenRef.current.live === false) {
      setScreenLive(false);
      return;
    }
    const result = await readScreen(id);
    if (!mountedRef.current || runSeqRef.current !== runToken) return;
    // A finished job may already be evicted server-side; the last polled frame
    // stays on screen in that case.
    if (result.kind === "frame") {
      lastScreenRef.current = { screen: result.screen, live: result.live };
      setScreen(result.screen);
      setScreenFailed(false);
    } else {
      setScreenFailed(true);
    }
    setScreenLive(false);
  }

  const sendToPty = async (data: string) => {
    if (!jobId) return;
    try {
      const r = await fetch("/my/api/pty/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, data }),
      });
      if (!r.ok) setError("failed to send input (" + r.status + ")");
    } catch (e) {
      setError(String(e));
    }
  };

  const run = async () => {
    if (!command.trim() || running) return;
    setRunning(true);
    setError(null);
    setOutput("");
    setScreen(null);
    setScreenLive(false);
    setScreenFailed(false);
    setShowRawLog(false);
    setJobId(null);
    lastScreenRef.current = null;
    stopPolling();
    const runToken = ++runSeqRef.current;
    // Track the id locally: `jobId` state is stale inside this async closure.
    let activeJobId = "";
    let backgroundStarted = false;
    try {
      const r = await fetch("/my/api/project/" + encodeURIComponent(name || "") + "/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, command, background: inBackground }),
      });
      const cwdHeader = r.headers.get("X-Cwd");
      if (cwdHeader) setCwd(decodeURIComponent(cwdHeader));
      const headerJobId = r.headers.get("X-Job-Id") || "";
      if (headerJobId) {
        activeJobId = headerJobId;
        setJobId(headerJobId);
        // Start the live frame as soon as the job id is known — before the
        // raw stream starts producing output.
        startPolling(headerJobId);
      }
      const contentType = r.headers.get("Content-Type") || "";
      if (inBackground && contentType.includes("application/json")) {
        const d = await r.json();
        if (d?.success) {
          if (d?.jobId) {
            activeJobId = String(d.jobId);
            setJobId(activeJobId);
            startPolling(activeJobId);
          }
          setOutput(`Started in background\nPID: ${d?.pid}\nLog: ${d?.log}\n jobId: ${d?.jobId}`);
          backgroundStarted = true;
        } else {
          setError(d?.error || "failed to start background process");
        }
        return;
      }
      if (!r.ok) {
        // API errors (404 project not found, 400 missing fields) arrive as
        // JSON, not a terminal stream — surface them as errors, not output.
        try {
          const d = await r.json();
          setError(d?.error || "request failed: " + r.status);
        } catch {
          setError("request failed: " + r.status);
        }
        setRunning(false);
        return;
      }
      const reader = r.body?.getReader();
      if (!reader) {
        setError("no response body");
        setRunning(false);
        return;
      }
      const decoder = new TextDecoder();
      let accumulated = "";
      // The server prefixes one sentinel byte so headers flush before silent
      // output; drop it from the first chunk so it never reaches the raw log.
      let sentinelHandled = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
        // Skip empty reads so a zero-length first chunk cannot consume the
        // one-shot strip before the sentinel arrives.
        if (!sentinelHandled && accumulated.length > 0) {
          accumulated = stripPtyStreamSentinel(accumulated);
          sentinelHandled = true;
        }
        setOutput(accumulated);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
      if (!backgroundStarted) {
        if (activeJobId) await finishPolling(activeJobId, runToken);
        else stopPolling();
      }
    }
  };

  return (
    <div>
      <div className="mb-4 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-2 sm:flex sm:flex-wrap sm:gap-x-3">
        <a href="/my/projects" className="order-1 shrink-0 whitespace-nowrap text-xs text-accent-collaboration hover:underline">← Back to projects</a>
        <h1
          className="order-3 col-span-2 min-w-0 truncate text-2xl font-semibold font-display sm:order-2 sm:col-span-1 sm:flex-1"
          title={`Project: ${name}`}
        >
          Project: {name}
        </h1>
        <div className="order-2 flex shrink-0 items-center gap-2 sm:order-3 sm:ml-auto">
          <a
            href={`/my/project/${encodeURIComponent(name)}/config`}
            title="Project config"
            aria-label="Project config"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border border-transparent text-text-muted transition-colors duration-150 hover:border-border hover:bg-surface hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-paper"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              className="h-5 w-5 shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </a>
          <a
            href={`/my/schedule/add?project=${encodeURIComponent(name)}`}
            title="Add schedule item"
            aria-label="Add schedule item"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border border-transparent text-text-muted transition-colors duration-150 hover:border-border hover:bg-surface hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-paper"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              className="h-5 w-5 shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M21 13V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8" />
              <path d="M16 2v4" />
              <path d="M8 2v4" />
              <path d="M3 10h18" />
              <path d="M19 16v6" />
              <path d="M16 19h6" />
            </svg>
          </a>
        </div>
      </div>
      <div className="mb-2">
        <input
          id="bash-command"
          type="text"
          value={command}
          onInput={(e) => setCommand(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === "Enter") run(); }}
          placeholder="Enter bash command..."
          className="w-full px-3 py-2 rounded-sm border border-border bg-surface text-text-primary font-code"
        />
      </div>
      <div className="flex items-center gap-3 mb-4">
        <button
          id="bash-run"
          onClick={run}
          disabled={running || !command.trim()}
          className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
        >
          {running ? "Running..." : "Run"}
        </button>
        <label className="flex items-center gap-1 text-sm text-text-muted cursor-pointer">
          <input
            id="bash-background"
            type="checkbox"
            checked={inBackground}
            onChange={(e) => setInBackground(e.target.checked)}
          />
          Run in background
        </label>
      </div>
      {cwd && <div className="text-xs text-text-muted mb-2 font-code">cwd: {cwd}</div>}
      {jobId && (
        <div className="flex items-center gap-2 mb-2">
          <input
            id="pty-input"
            type="text"
            value={stdin}
            onInput={(e) => setStdin(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && stdin) {
                sendToPty(stdin + "\n");
                setStdin("");
              }
            }}
            placeholder="Send keystrokes to the running process..."
            className="flex-1 px-3 py-2 rounded-sm border border-border bg-surface text-text-primary font-code"
          />
          <button
            id="pty-send"
            onClick={() => { if (stdin) { sendToPty(stdin + "\n"); setStdin(""); } }}
            className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
          >
            Send
          </button>
          <button
            id="pty-intr"
            onClick={() => sendToPty("\u0003")}
            title="Send Ctrl-C"
            className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
          >
            Ctrl-C
          </button>
        </div>
      )}
      {error && <div className="text-red-500 text-sm mb-2">{error}</div>}
      {screen !== null && (
        <div className="mb-1 text-xs text-text-muted" data-testid="pty-screen-status">
          {screenLive ? "Live screen" : "Final screen"}
        </div>
      )}
      {screen !== null ? (
        <pre
          data-testid="pty-screen"
          className="border border-border rounded-sm p-3 bg-surface font-code text-sm overflow-auto max-h-96 whitespace-pre leading-none"
        >
          {renderScreenNodes(screen)}
        </pre>
      ) : screenFailed && output !== null ? (
        <pre
          data-testid="pty-raw-fallback"
          className="border border-border rounded-sm p-3 bg-surface font-code text-sm overflow-auto max-h-96 whitespace-pre leading-none"
        >
          {renderScreenNodes(stripAnsi(output))}
        </pre>
      ) : null}
      {output !== null && (
        <div className="mt-2">
          <button
            id="toggle-raw-log"
            type="button"
            onClick={() => setShowRawLog((value) => !value)}
            className="text-xs text-accent-collaboration hover:underline"
          >
            {showRawLog ? "Hide raw log" : "Show raw log"}
          </button>
          {showRawLog && (
            <pre
              data-testid="pty-raw-log"
              className="mt-2 border border-border rounded-sm p-3 bg-surface font-code text-sm overflow-auto max-h-96 whitespace-pre-wrap"
            >
              {stripAnsi(output)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
