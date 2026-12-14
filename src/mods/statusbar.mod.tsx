import React from "react";
import { PageSlotsContext } from "../lib/web/layout-screen";

/**
 * The session state line: status text plus the waiting reason on hover.
 * Props: { state?: string, waiting?: string }.
 *
 * This is the `#session-state` element of the bottom bar - the closest thing to
 * a status bar the app has today (there is no global statusbar yet).
 *
 * The page already renders that element (it owns the live status, the scroll
 * controls next to it and their refs), so in layout mode this block is its
 * named slot, not a second copy: a block placeholder with the same id, which
 * the page fills. Identity stays with the page, placement with the layout.
 */
export default function StatusBar({ props }: { props: Record<string, unknown> }) {
  const state = typeof props.state === "string" ? props.state : "";
  const waiting = typeof props.waiting === "string" ? props.waiting : undefined;
  const slots = React.useContext(PageSlotsContext);
  const slot = slots["session-state"];
  if (props.slot === true && slot) return <>{slot}</>;
  if (props.slot === true) {
    return <div id="session-state" data-session-state-slot="" className="min-w-0 flex-1" />;
  }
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
