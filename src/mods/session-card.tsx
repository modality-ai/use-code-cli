import React from "react";

/**
 * One session card, shared by the session-card mod and the sessions list.
 * Mirrors SessionsApp's card look without its data fetching: the caller
 * supplies the fields.
 */
export function SessionCard({
  name,
  status,
  cwd,
  lastPrompt,
}: {
  name?: string;
  status?: string;
  cwd?: string;
  lastPrompt?: string;
}) {
  return (
    <div className="flex h-48 flex-col gap-2 overflow-hidden rounded-sm border border-border bg-surface p-3">
      <div className="flex items-center gap-2">
        <a
          href={name ? `/my/session/${encodeURIComponent(name)}` : "#"}
          className="text-text-primary truncate font-semibold"
        >
          {name || "unnamed"}
        </a>
        <span className="text-text-muted text-xs">{status || "idle"}</span>
      </div>
      {cwd && <span className="font-code text-text-muted truncate text-xs">{cwd}</span>}
      {lastPrompt && <p className="text-text-muted line-clamp-3 text-sm">{lastPrompt}</p>}
    </div>
  );
}
