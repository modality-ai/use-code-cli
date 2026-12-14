import React from "react";
import { SessionCard } from "./session-card";

/**
 * The /my/sessions list region: a heading plus the responsive card grid.
 * Props: { heading?: string, sessions?: object[] } - each entry is handed to
 * the shared session card by the same prop names.
 */
export default function SessionsList({ props }: { props: Record<string, unknown> }) {
  const sessions = Array.isArray(props.sessions) ? (props.sessions as Record<string, unknown>[]) : [];
  const heading = typeof props.heading === "string" ? props.heading : "Sessions";
  const str = (s: Record<string, unknown>, k: string) => (typeof s[k] === "string" ? (s[k] as string) : undefined);
  return (
    <section aria-label={heading} className="flex flex-col gap-3">
      <h1 className="text-text-primary text-lg font-semibold">{heading}</h1>
      {sessions.length === 0 ? (
        <p className="text-text-muted">No active sessions.</p>
      ) : (
        <div role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
          {sessions.map((s, i) => (
            <div role="listitem" key={String(s.name ?? i)}>
              <SessionCard name={str(s, "name")} status={str(s, "status")} cwd={str(s, "cwd")} lastPrompt={str(s, "lastPrompt")} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
