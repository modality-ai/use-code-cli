"use client";

import { useEffect, useState } from "react";
import { connectSseStream } from "../sse-stream";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import IconLink from "../../../lib/ui/atoms/IconLink";
import { ChatPlusIcon } from "../../../lib/web/icons";
// Same waiting vocabulary as the transcript indicator: one source of truth.
import { asksUserQuestion, classifyWaiting, waitingFull, waitingSummary } from "../../../lib/needs-you/waiting-text";
import { cleanPrompt } from "../../../lib/prompt";
import PathTail from "./PathTail.client";
import { STOP_BUSY, StopFailed, StopSessionConfirm, useFocusAfterStop } from "./stop-confirm";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";

// Client-side enhancement for the sessions page, Next.js style: page.tsx
// imports this 'use client' component. SSR renders the initial list, and the
// client hydrates that markup instead of re-rendering it.

export interface Session {
  name?: string;
  sessionId?: string;
  hero?: string;
  status?: string;
  waitingFor?: string;
  /** The question an idle session's last reply ended on, else null. */
  asksUser?: string | null;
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

export default function SessionsApp({ initial }: { initial?: Session[] }) {
  const here = useHerePath("/my/sessions");
  useReturnPoint(here, "Sessions");
  const [sessions, setSessions] = useState<Session[]>(() =>
    Array.isArray(initial) ? initial : [],
  );
  const [error, setError] = useState<string | null>(null);
  // 0 until the first live tick: keeps markup deterministic across SSR and hydration.
  const [lastUpdated, setLastUpdated] = useState(0);
  const [stopping, setStopping] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; text: string } | null>(null);
  // S5: Stop asks first; the stop runs only on "Stop session".
  const [confirming, setConfirming] = useState<Session | null>(null);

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

  const stopSession = async (s: Session) => {
    const name = String(s.sessionId || s.name || "").trim();
    if (!name) return;
    const fail = (why: unknown) => setFailed({ key: name, text: `Could not stop ${s.name || name}: ${why}` });
    if (stopping) return fail(STOP_BUSY);
    setStopping(name);
    setFailed(null);
    try {
      const r = await fetch("/my/api/session/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the confirm dialog calls this: the server log records it (S5).
        body: JSON.stringify({ name, confirmed: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.success !== false) {
        // Optimistically drop the session from the list; the SSE stream
        // will reconcile (and re-add it) if the stop did not actually land.
        setSessions((prev) =>
          (Array.isArray(prev) ? prev : []).filter(
            (x) => String(x?.sessionId || x?.name || "").trim() !== name,
          ),
        );
      } else fail(d?.error || `request failed (${r.status})`);
    } catch (e) {
      fail(e instanceof Error ? e.message : e);
    } finally {
      setStopping(null);
    }
  };

  const rows = Array.isArray(sessions) ? sessions : [];
  useFocusAfterStop(stopping, rows);
  // The icon sits BESIDE the breadcrumb, not inside it: inside the wrapping
  // row with ml-auto it fell onto its own line at 360px.
  const breadcrumb = (
    <div className="mb-4 flex items-start gap-2">
      <Breadcrumb
        className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-2"
        currentClassName="text-2xl font-semibold font-display"
        returnFor={here}
        items={[
          { label: "Home", href: "/" },
          { label: "Sessions" },
        ]}
      >
        {!error && lastUpdated > 0 && (
          <span className="text-xs text-text-muted font-mono tabular-nums min-w-36 inline-block text-left">
            Live · updated {new Date(lastUpdated).toLocaleTimeString()}
          </span>
        )}
      </Breadcrumb>
      <IconLink href="/my/projects?from=session-create" label="Create session" icon={<ChatPlusIcon />} />
    </div>
  );
  if (error) {
    return (
      <div>
        {breadcrumb}
        <p className="text-text-primary">Error: {error}</p>
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <div>
        {breadcrumb}
        <p className="text-text-muted">No active sessions.</p>
        <a
          href="/my/projects?from=session-create"
          className="mt-3 inline-flex h-11 items-center gap-2 rounded-pill border border-teal-line bg-teal-soft px-4 text-sm font-medium text-accent-collaboration hover:border-accent-collaboration hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          <ChatPlusIcon className="h-4 w-4 shrink-0" />
          Create a session
        </a>
      </div>
    );
  }
  return (
    <div>
      {breadcrumb}
      <div role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
        {rows.map((s, i) => {
          const prompt = cleanPrompt(s.lastPrompt || "");
          const name = s.name || s.sessionId || "";
          return (
            <div
              role="listitem"
              key={s.sessionId || s.name || i}
              className="flex h-48 flex-col gap-2 overflow-hidden rounded-sm border border-border bg-surface p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <a
                  href={"/my/session/" + encodeURIComponent(s.sessionId || s.name || "")}
                  className="min-w-0 flex-1 truncate rounded-sm font-semibold text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
                  title={name}
                >
                  {name}
                </a>
                {s.launchedBy === "pty" && (
                  // Same dashed cue as the session page's chat input, so the
                  // list and the detail view mark the same thing one way.
                  <span
                    data-launched-by="pty"
                    title="Launched from terminal"
                    aria-label="Launched from terminal"
                    className="shrink-0 self-center rounded-full border border-dashed border-text-muted/60 bg-border/20 px-2 py-0.5 text-xs text-text-muted"
                  >
                    ⌨ PTY
                  </span>
                )}
                <button
                  type="button"
                  className="shrink-0 cursor-pointer rounded-sm border border-border bg-surface px-3 py-1 text-text-primary hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
                  onClick={(e) => {
                    // Focused first (Safari does not on click): the confirm returns focus here.
                    e.currentTarget.focus();
                    setConfirming(s);
                  }}
                  disabled={!!stopping}
                  aria-label={"Stop session " + name}
                  aria-busy={stopping === (s.sessionId || s.name)}
                >
                  {stopping === (s.sessionId || s.name) ? "Stopping…" : "Stop"}
                </button>
              </div>
              <div className="truncate font-code text-sm text-text-muted">
                {(s.hero || "-") + " · "}
                {s.status === "busy" && <span aria-hidden="true">{"⏳ "}</span>}
                {s.status === "waiting" || asksUserQuestion(s)
                  ? (() => {
                      // `lastUpdated` is 0 until the first client refresh, so SSR
                      // markup never carries the stale marker.
                      const waiting = classifyWaiting({ status: s.status, waitingFor: s.waitingFor, statusUpdatedAt: s.statusUpdatedAt, updatedAt: s.updatedAt, now: lastUpdated || null, asksUser: s.asksUser });
                      return <span data-waiting-reason="" title={waitingFull(waiting)}>{waitingSummary(waiting)}</span>;
                    })()
                  : s.status || "-"}
              </div>
              <PathTail path={s.cwd || ""} className="font-code text-xs text-text-muted" />
              {failed && failed.key === (s.sessionId || s.name) ? (
                <StopFailed text={failed.text} ready={!stopping} />
              ) : (
                <div className="mt-auto line-clamp-3 wrap-break-word text-sm text-text-primary" title={prompt}>
                  {prompt}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <StopSessionConfirm
        name={confirming ? confirming.name || confirming.sessionId || "" : null}
        onConfirm={() => {
          const s = confirming;
          setConfirming(null);
          if (s) void stopSession(s);
        }}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}

// Hydration is performed automatically by the build shim (see tools/build-client.ts).
