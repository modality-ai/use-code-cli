"use client";

import React from "react";
import PathTail from "../web/my/sessions/PathTail.client";
// The list's own PO rule: the same predicate, not a second copy of it.
import { isPo } from "../web/my/session/[name]/project-sessions";

/**
 * One session card, shared by the session-card mod and the sessions list.
 * Mirrors SessionsApp's card look without its data fetching: the caller
 * supplies the fields and, when the page is mounted, the controls' behaviour
 * (Stop and the cwd path) so the layout renders exactly what legacy does.
 */
export function SessionCard({
  name,
  hero,
  status,
  cwd,
  lastPrompt,
  launchedBy,
  onStop,
  stopPending,
  stopError,
}: {
  name?: string;
  hero?: string;
  status?: string;
  cwd?: string;
  lastPrompt?: string;
  /** "pty" when the session's process tree came from a terminal. */
  launchedBy?: "pty" | null;
  /** Stop this session; omitted in the static preview (no page behind it). */
  onStop?: () => void;
  stopPending?: boolean;
  /** The Stop request's failure, shown on this card only. */
  stopError?: string;
}) {
  const po = isPo({ hero, status } as never);
  return (
    <div
      data-session-card=""
      data-look={po ? "po" : undefined}
      className="flex h-48 flex-col gap-2 overflow-hidden rounded-sm border border-border bg-surface p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <a
          href={name ? `/my/session/${encodeURIComponent(name)}` : "#"}
          title={name}
          className="text-accent-collaboration hover:underline focus-visible:ring-accent-collaboration min-w-0 flex-1 truncate rounded-sm font-semibold focus-visible:ring-2 focus-visible:outline-none"
        >
          {name || "unnamed"}
        </a>
        {launchedBy === "pty" && (
          // The legacy card's cue, same glyph, style and label.
          <span
            data-launched-by="pty"
            title="Launched from terminal"
            aria-label="Launched from terminal"
            className="border-text-muted/60 bg-border/20 text-text-muted shrink-0 self-center rounded-full border border-dashed px-2 py-0.5 text-xs"
          >
            ⌨ PTY
          </span>
        )}
        {onStop && (
          <button
            type="button"
            className="border-border bg-surface text-text-primary hover:bg-border/30 focus-visible:ring-accent-collaboration shrink-0 cursor-pointer rounded-sm border px-3 py-1 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:outline-none"
            onClick={onStop}
            disabled={stopPending === true}
            aria-label={"Stop session " + (name || "")}
            aria-busy={stopPending === true}
            data-stop-session={name}
          >
            {stopPending ? "Stopping…" : "Stop"}
          </button>
        )}
      </div>
      <div className="text-text-muted truncate font-code text-sm">
        {(hero || "-") + " · "}
        {status || "-"}
        {po && (
          // PO identity: its own tag, in the PO accent (the strip's colour).
          <span
            data-po-tag=""
            aria-label="Product Owner"
            className="bg-accent-po text-surface ml-2 rounded-sm px-1 py-px font-code text-[10px] font-semibold tracking-wider"
          >
            PO
          </span>
        )}
      </div>
      {cwd && <PathTail path={cwd} className="text-text-muted font-code text-xs" />}
      {stopError && (
        <p role="alert" data-stop-error="" className="text-xs text-orange">
          {stopError}
        </p>
      )}
      {lastPrompt && (
        <div className="text-text-primary mt-auto line-clamp-3 break-words text-sm" title={lastPrompt}>
          {lastPrompt}
        </div>
      )}
    </div>
  );
}
