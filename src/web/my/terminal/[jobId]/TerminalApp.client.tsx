"use client";

import React, { useEffect, useRef, useState } from "react";
import type { FitAddon } from "@xterm/addon-fit";
import type { IDisposable, Terminal } from "@xterm/xterm";
import { connectSseStream } from "../../sse-stream";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { useReturnPoint } from "../../../../lib/web/return-point";
import {
  terminalCrumbs,
  terminalLabel,
  terminalLocation,
  terminalNoticeText,
  type TerminalNotice,
} from "../terminal-breadcrumb";
import {
  createCursorTracker,
  createInputCoalescer,
  createInputGate,
  createResizeReporter,
  streamError,
  TERMINAL_PATHS,
  terminalStreamUrl,
  type ConnectionState,
  type FramePayload,
} from "../terminal-transport";
import {
  createFrameScheduler,
  createTrailingDebounce,
  RESIZE_SETTLE_MS,
  terminalHeight,
} from "../terminal-fit";

export interface TerminalAppProps {
  jobId: string;
  /** The owning session (name + id), shown in the breadcrumb. */
  owner?: { name: string; sessionId: string } | null;
  /** Path + search as the app shell keys this page (from loadData). */
  location?: string;
  /** Set when the URL's target has no web terminal: shown instead of xterm. */
  notice?: TerminalNotice;
}

const STATE_TEXT: Record<ConnectionState, string> = {
  connecting: "connecting…",
  connected: "connected",
  reconnecting: "reconnecting…",
  closed: "closed",
};

const STATE_CLASS: Record<ConnectionState, string> = {
  connecting: "text-text-muted",
  connected: "text-accent-collaboration",
  reconnecting: "text-orange",
  closed: "text-text-muted",
};

/** POST JSON; failures are surfaced, never swallowed. */
async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/**
 * Web terminal over SSE output + HTTP input (no WebSocket).
 *
 * The terminal is the xterm.js emulator; output arrives as base64 frames on
 * /my/api/pty/stream and is resumed from the last cursor on reconnect, input goes
 * back raw (the PTY echoes it - no local echo in v1, so a TUI may feel laggy),
 * and the fit addon's geometry is posted to /my/api/pty/resize.
 */
export default function TerminalApp({ jobId, owner, location, notice }: TerminalAppProps) {
  const returnFor = location || terminalLocation(null, jobId);
  useReturnPoint(returnFor, terminalLabel(owner));
  const hostRef = useRef<HTMLDivElement | null>(null);
  /** Where xterm opens: no padding or border of its own, so FitAddon (which
   *  reads its parent's CSS height) fits the rows to the real inner box. */
  const screenRef = useRef<HTMLDivElement | null>(null);
  /** Reads env(safe-area-inset-bottom) as px (0 off iOS, or without viewport-fit=cover). */
  const insetProbeRef = useRef<HTMLDivElement | null>(null);
  const [conn, setConn] = useState<ConnectionState>("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!jobId) return;
    const host = hostRef.current;
    const screen = screenRef.current;
    if (!host || !screen) return;

    const tracker = createCursorTracker(0);
    // Viewing is passive: nothing reaches the PTY until the person interacts,
    // and xterm's replies to queries in the replayed history never do.
    const gate = createInputGate();
    const LONE_MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS"]);
    const onUserEvent = (e: Event) => {
      if (e instanceof KeyboardEvent && LONE_MODIFIERS.has(e.key)) return;
      gate.userEvent(Date.now());
    };
    // Capture phase on the terminal's own element: these fire before xterm
    // turns them into data. Mobile keyboards often send input/beforeinput
    // with no usable keydown, so those count too. Focus and blur do not.
    const USER_EVENTS = ["keydown", "beforeinput", "input", "paste", "compositionend", "mousedown"] as const;
    for (const type of USER_EVENTS) screen.addEventListener(type, onUserEvent, true);
    /** The first frame of each connection is the retained history, not live output. */
    let replayPending = true;
    let disposed = false;
    let term: Terminal | null = null;
    let inputDisposable: IDisposable | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let closeSse: (() => void) | null = null;

    const report = createResizeReporter((cols, rows) => {
      void postJson(TERMINAL_PATHS.resize, { jobId, cols, rows }).catch((e) =>
        setError(`resize failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    });
    // Every re-fit resizes the session's real PTY: report the settled size once.
    const settled = createTrailingDebounce(
      (cols: number, rows: number) => report(cols, rows),
      RESIZE_SETTLE_MS,
      (cb, ms) => setTimeout(cb, ms),
      (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    );

    // The box fills the rest of the visible page: the visual viewport (which
    // excludes the iOS keyboard and toolbars), not 100vh. Fixed px from here
    // on; the dvh class only covers the first paint.
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const sizeHost = () => {
      const top = host.getBoundingClientRect().top + window.scrollY;
      const insetBottom = parseFloat(insetProbeRef.current ? window.getComputedStyle(insetProbeRef.current).paddingBottom : "0") || 0;
      const h = terminalHeight({ innerHeight: window.innerHeight, vv, top, insetBottom });
      const px = `${h}px`;
      if (host.style.height !== px) host.style.height = px;
    };
    const frame = createFrameScheduler(sizeHost, (cb) => requestAnimationFrame(cb), (id) => cancelAnimationFrame(id));
    const onViewport = () => frame.schedule();
    sizeHost();
    vv?.addEventListener("resize", onViewport);
    vv?.addEventListener("scroll", onViewport);
    window.addEventListener("resize", onViewport);
    window.addEventListener("orientationchange", onViewport);

    const coalescer = createInputCoalescer(
      (data) => {
        void postJson(TERMINAL_PATHS.input, { jobId, data }).catch((e) =>
          setError(`input failed: ${e instanceof Error ? e.message : String(e)}`),
        );
      },
      (cb) => requestAnimationFrame(cb),
      (id) => cancelAnimationFrame(id),
    );

    void (async () => {
      // Loaded lazily so the emulator + addon stay out of the first paint.
      const [xterm, addonFit] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;
      const terminal = new xterm.Terminal({
        cursorBlink: true,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 13,
        theme: { background: "#0b0f14", foreground: "#e6edf3" },
      });
      term = terminal;
      const fit: FitAddon = new addonFit.FitAddon();
      terminal.loadAddon(fit);
      terminal.open(screen);
      try {
        fit.fit();
        report(terminal.cols, terminal.rows);
      } catch {}

      inputDisposable = terminal.onData((data) => {
        if (gate.allow(data, Date.now())) coalescer.push(data);
      });

      // Fit on container changes, then tell the PTY the new geometry.
      resizeObserver = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {
          return;
        }
        settled.call(terminal.cols, terminal.rows);
      });
      resizeObserver.observe(screen);

      closeSse = connectSseStream(
        terminalStreamUrl(jobId, 0),
        {
          onOpen: () => {
            // A (re)connection starts with a catch-up frame: history again.
            replayPending = true;
            setConn("connected");
          },
          onMessage: (payload) => {
            // Without this the stream would end and reconnect forever against
            // a job that can no longer stream.
            const failure = streamError(payload);
            if (failure) {
              closeSse?.();
              setConn("closed");
              setError(failure);
              return;
            }
            const frame = tracker.apply(payload as FramePayload);
            // A reset frame is a full redraw of history, like the first frame.
            const replay = replayPending || frame.reset;
            replayPending = false;
            if (frame.reset) terminal.reset();
            if (!frame.data) return;
            if (replay) {
              // xterm answers queries while it parses; the callback runs once
              // this chunk is parsed, so every reply to it falls inside.
              gate.beginReplay();
              terminal.write(frame.data, () => gate.endReplay());
            } else {
              gate.noteLiveOutput(frame.data);
              terminal.write(frame.data);
            }
          },
          onNoContent: () => {
            setConn("closed");
          },
          onHttpError: (e) => {
            setConn("closed");
            setError(e.message);
          },
          onDisconnect: () => {
            setConn("reconnecting");
          },
        },
        {},
        () =>
          // Reconnect resumes from the last frame: no output is replayed twice
          // and none is lost while the connection was down.
          terminalStreamUrl(jobId, tracker.value),
      );
    })().catch((e) => {
      if (disposed) return;
      setConn("closed");
      setError(`terminal failed to load: ${e instanceof Error ? e.message : String(e)}`);
    });

    return () => {
      disposed = true;
      for (const type of USER_EVENTS) screen.removeEventListener(type, onUserEvent, true);
      frame.dispose();
      settled.dispose();
      vv?.removeEventListener("resize", onViewport);
      vv?.removeEventListener("scroll", onViewport);
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("orientationchange", onViewport);
      closeSse?.();
      resizeObserver?.disconnect();
      inputDisposable?.dispose();
      coalescer.dispose();
      term?.dispose();
    };
  }, [jobId]);

  if (notice) {
    // No jobId reaches here, so the effect above never opened the stream.
    return (
      <div className="flex flex-col gap-3">
        <Breadcrumb items={terminalCrumbs(owner)} currentAs="span" returnFor={returnFor} />
        <p id="terminal-notice" role="status" className="text-sm">
          {terminalNoticeText(notice)}
        </p>
        {notice.kind === "no-pty" && (
          <a id="terminal-notice-session" className="text-sm underline" href={"/my/session/" + encodeURIComponent(notice.sessionId)}>
            Open {notice.name}
          </a>
        )}
      </div>
    );
  }

  return (
    // -mb-10 cancels the page container's bottom padding + margin (py-4 +
    // my-6 = 2.5rem), so the terminal ends at the page bottom with no gap and
    // no scroll. Side insets keep a landscape notch clear.
    <div className="-mb-10 flex flex-col gap-2 pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      <div ref={insetProbeRef} aria-hidden="true" className="pointer-events-none invisible absolute h-0 pb-[env(safe-area-inset-bottom)]" />
      {/* Inside the measured area: the box's real top already includes this row. */}
      <Breadcrumb items={terminalCrumbs(owner)} currentAs="span" returnFor={returnFor} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span id="terminal-state" role="status" aria-live="polite" className={STATE_CLASS[conn]}>
          ● {STATE_TEXT[conn]}
        </span>
        <span id="terminal-transport" className="text-text-muted">
          transport: SSE + HTTP
        </span>
        <span id="terminal-job" className="text-text-muted font-code truncate">
          job {jobId}
        </span>
        {error && (
          <span id="terminal-error" className="text-orange">
            ⚠ {error}
          </span>
        )}
      </div>
      <div
        id="terminal-host"
        ref={hostRef}
        className="h-[calc(100vh-9rem)] supports-[height:100dvh]:h-[calc(100dvh-9rem)] min-h-30 overflow-hidden rounded-lg border border-border bg-[#0b0f14] p-2"
        aria-label="Terminal output"
      >
        <div ref={screenRef} className="h-full w-full overflow-hidden" />
      </div>
    </div>
  );
}
