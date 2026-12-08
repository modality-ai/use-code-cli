"use client";

import React, { useEffect, useRef, useState } from "react";
import type { FitAddon } from "@xterm/addon-fit";
import type { IDisposable, Terminal } from "@xterm/xterm";
import { connectSseStream } from "../../sse-stream";
import {
  createCursorTracker,
  createInputCoalescer,
  createResizeReporter,
  streamError,
  TERMINAL_PATHS,
  terminalStreamUrl,
  type ConnectionState,
  type FramePayload,
} from "../terminal-transport";

export interface TerminalAppProps {
  jobId: string;
}

const STATE_TEXT: Record<ConnectionState, string> = {
  connecting: "connecting…",
  connected: "connected",
  reconnecting: "reconnecting…",
  closed: "closed",
};

const STATE_CLASS: Record<ConnectionState, string> = {
  connecting: "text-text-muted",
  connected: "text-green",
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
export default function TerminalApp({ jobId }: TerminalAppProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [conn, setConn] = useState<ConnectionState>("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!jobId) return;
    const host = hostRef.current;
    if (!host) return;

    const tracker = createCursorTracker(0);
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
      terminal.open(host);
      try {
        fit.fit();
        report(terminal.cols, terminal.rows);
      } catch {}

      inputDisposable = terminal.onData((data) => coalescer.push(data));

      // Fit on container changes, then tell the PTY the new geometry.
      resizeObserver = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {
          return;
        }
        report(terminal.cols, terminal.rows);
      });
      resizeObserver.observe(host);

      closeSse = connectSseStream(
        terminalStreamUrl(jobId, 0),
        {
          onOpen: () => {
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
            if (frame.reset) terminal.reset();
            if (frame.data) terminal.write(frame.data);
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
      closeSse?.();
      resizeObserver?.disconnect();
      inputDisposable?.dispose();
      coalescer.dispose();
      term?.dispose();
    };
  }, [jobId]);

  return (
    <div className="flex flex-col gap-2">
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
        className="h-[70vh] min-h-64 overflow-hidden rounded-lg border border-border bg-[#0b0f14] p-2"
        aria-label="Terminal output"
      />
    </div>
  );
}
