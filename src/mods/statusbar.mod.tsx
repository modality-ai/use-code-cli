import React from "react";

/**
 * The session state line: status text plus the waiting reason on hover.
 * Props: { state?: string, waiting?: string }.
 *
 * This is the `#session-state` element of the bottom bar - the closest thing to
 * a status bar the app has today (there is no global statusbar yet).
 */
export default function StatusBar({ props }: { props: Record<string, unknown> }) {
  const state = typeof props.state === "string" ? props.state : "";
  const waiting = typeof props.waiting === "string" ? props.waiting : undefined;
  return (
    <span
      id="session-state"
      role="status"
      aria-live="polite"
      title={waiting}
      className="text-text-muted ml-auto text-xs whitespace-nowrap"
    >
      {state}
    </span>
  );
}
