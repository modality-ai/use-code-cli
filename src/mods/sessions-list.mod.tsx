import React from "react";
import { SessionCard } from "./session-card";
import { SessionsContext } from "../lib/web/layout-screen";
import Breadcrumb from "../lib/ui/molecules/Breadcrumb";

/**
 * The /my/sessions list region: a heading plus the responsive card grid.
 * Props: { heading?: string, sessions?: object[] } - each entry is handed to
 * the shared session card by the same prop names.
 */
export default function SessionsList({ props }: { props: Record<string, unknown> }) {
  // The page's live feed wins over the layout's snapshot: the layout file is
  // static, so its list would never follow the stream or carry the controls.
  const feed = React.useContext(SessionsContext);
  const sessions = feed
    ? feed.sessions
    : Array.isArray(props.sessions)
      ? (props.sessions as Record<string, unknown>[])
      : [];
  const heading = typeof props.heading === "string" ? props.heading : "Sessions";
  const str = (s: Record<string, unknown>, k: string) => (typeof s[k] === "string" ? (s[k] as string) : undefined);
  // Same classes as the legacy page's breadcrumb, so the heading keeps its size
  // and display font (the legacy "Sessions" title IS the breadcrumb's current
  // item - one h1, not two).
  const breadcrumbClass = "flex items-center gap-2 mb-4";
  const headingClass = "text-2xl font-semibold font-display";
  const updated = feed?.lastUpdated ?? 0;
  return (
    <section aria-label={heading} className="flex flex-col gap-3">
      <Breadcrumb
        className={breadcrumbClass}
        currentClassName={headingClass}
        items={[{ label: "Home", href: "/" }, { label: heading }]}
      >
        {/* The live tick is the page's (SessionsContext), not a second timer;
            0 means no tick yet, so SSR markup carries nothing stale. */}
        {updated > 0 && (
          <span data-live-updated="" className="text-xs text-text-muted font-mono tabular-nums min-w-36 inline-block text-left">
            Live · updated {new Date(updated).toLocaleTimeString()}
          </span>
        )}
      </Breadcrumb>
      {sessions.length === 0 ? (
        <p className="text-text-muted">No active sessions.</p>
      ) : (
        <div role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
          {sessions.map((s, i) => {
            const st = feed?.stopState?.(s);
            return (
              <div role="listitem" key={String(s.sessionId ?? s.name ?? i)}>
                <SessionCard
                  name={str(s, "name")}
                  hero={str(s, "hero")}
                  launchedBy={s.launchedBy === "pty" ? "pty" : null}
                  status={str(s, "status")}
                  cwd={str(s, "cwd")}
                  lastPrompt={str(s, "lastPrompt")}
                  onStop={feed?.stop ? () => feed.stop!(s) : undefined}
                  stopPending={st?.pending}
                  stopError={st?.error}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
