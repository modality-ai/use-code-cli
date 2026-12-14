"use client";

import React, { useEffect, useState } from "react";
import { connectSseStream } from "../sse-stream";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
// Same waiting vocabulary as the transcript indicator: one source of truth.
import { classifyWaiting, waitingFull, waitingSummary } from "../../../lib/waiting-text";
import PathTail from "./PathTail.client";
import LayoutScreen from "../../../lib/web/layout-screen";
import { useStopSession } from "./use-stop-session";

// Client-side enhancement for the sessions page, Next.js style: page.tsx
// imports this 'use client' component. SSR renders the initial list, and the
// client hydrates that markup instead of re-rendering it (Phase 4).

export interface Session {
  name?: string;
  sessionId?: string;
  hero?: string;
  status?: string;
  waitingFor?: string;
  cwd?: string;
  lastPrompt?: string;
  branch?: string;
  /** Last activity, ISO timestamp. */
  updatedAt?: string;
  /** When status/waitingFor last changed, ISO. */
  statusUpdatedAt?: string | null;
  /** "pty" when the session's process tree was launched from a terminal. */
  launchedBy?: "pty" | null;
}

function cleanPrompt(text: string): string {
  return String(text || "")
    .replace(/<\/?cross-session-message[^>]*>/g, "")
    .replace(/<!-- use-code-cli:auto-reply[^>]*-->/g, "")
    .replace(/This came from another Claude session[\s\S]*$/g, "")
    .replace(/^Another Claude session sent a message:\n/, "")
    .trim();
}

export default function SessionsApp({
  initial,
  layout,
  layoutError,
}: {
  initial?: Session[];
  /** The active layout, from the server for the layout renderer. */
  layout?: never;
  layoutError?: string;
}) {
  const [sessions, setSessions] = useState<Session[]>(() =>
    Array.isArray(initial) ? initial : [],
  );
  const [error, setError] = useState<string | null>(null);
  // 0 until the first live tick: keeps markup deterministic across SSR and hydration.
  const [lastUpdated, setLastUpdated] = useState(0);
  // Shared with the layout's card mod (see use-stop-session): per-card
  // pending/error, the same endpoint, the same optimistic removal.
  const { stop: stopSession, stateOf } = useStopSession((key) =>
    setSessions((prev) =>
      (Array.isArray(prev) ? prev : []).filter(
        (x) => String(x?.sessionId || x?.name || "").trim() !== key,
      ),
    ),
  );

  useEffect(() => {
    return connectSseStream("/my/api/sessions/events", {
      onMessage: (payload) => {
        const d = payload as { data?: Session[] };
        if (Array.isArray(d.data)) setSessions(d.data);
        setLastUpdated(Date.now());
        setError(null);
      },
      onParseError: (error) => setError(String(error)),
    });
  }, []);

  const rows = Array.isArray(sessions) ? sessions : [];
  // The layout renderer is the interface. The server already injected every
  // block's props into the layout, so this must not re-inject the boot list on
  // top of it (the boot list is the same data, but the layout may only use
  // part of it).
  return (
      <LayoutScreen
        screen="sessions"
        layout={layout}
        layoutError={layoutError}
        // The cards are layout blocks, but their controls are this page's:
        // the same rows, Stop handler and cwd affordance as the legacy tree.
        sessions={{
          sessions: rows as unknown as Record<string, unknown>[],
          stop: (s) => stopSession(s as Session),
          stopState: (s) => stateOf(s as Session),
          lastUpdated,
        }}
      />
  );
}

// Hydration is performed automatically by the build shim (see tools/build-client.ts).
