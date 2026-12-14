import React from "react";
import SwitcherStrip from "../web/my/session/[name]/SwitcherStrip.client";
import { PageSlotsContext, SwitcherContext } from "../lib/web/layout-screen";

/**
 * The same-project chip strip above the composer.
 * Props: { chips?: { name: string, status?: string }[], current?: string,
 * currentSessionId?: string, projectSize?: number, expanded?: boolean }.
 *
 * Chips are plain objects from the layout; the strip's interaction callbacks
 * are no-ops in the preview.
 */
export default function SessionSwitcherMod({ props }: { props: Record<string, unknown> }) {
  // Live values win over the layout snapshot while the page is mounted (the
  // layout file is static: its props never update on their own).
  const feed = React.useContext(SwitcherContext);
  const source = feed ? { ...props, ...feed } : props;
  const chips = Array.isArray(source.chips)
    ? (source.chips as Record<string, unknown>[]).filter((c) => c && typeof c.name === "string")
    : [];
  // Identity fields pass through untouched: hero drives the avatar and the PO
  // tag, launchedBy the pty badge, waitingFor/updatedAt the waiting reason.
  const list = chips.map((c, i) => ({
    ...c,
    name: String(c.name),
    status: typeof c.status === "string" ? c.status : "idle",
    sessionId: String(c.sessionId ?? `chip-${i}`),
  }));
  // "Current" is the session the page is showing, named by the layout (see
  // sessionBlockProps): guessing it from the first chip made the strip think
  // the only peer was itself and draw nothing.
  const cur = {
    name: typeof source.current === "string" ? source.current : "",
    sessionId: typeof source.currentSessionId === "string" ? source.currentSessionId : null,
  };
  // No chips yet is not "ready": the strip then reserves projectSize
  // placeholders instead of drawing an empty nav.
  const state = chips.length || source.settled ? ("ready" as const) : ("loading" as const);
  // The trigger and the dialog are the page's: when it provides the strip,
  // this block draws it instead of an inert copy. The fallback below is for a
  // layout rendered without a page (the static preview).
  const slots = React.useContext(PageSlotsContext);
  const slot = slots["session-switcher"];
  if (slot) return <>{slot}</>;
  return (
    <SwitcherStrip
      list={list as never}
      cur={cur as never}
      state={state}
      now={typeof source.now === "number" ? source.now : null}
      projectSize={typeof source.projectSize === "number" ? source.projectSize : undefined}
      settled={source.settled === true}
      expanded={source.expanded === true}
      onOpen={() => {}}
    />
  );
}
