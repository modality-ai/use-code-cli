import React from "react";
import ContextBar from "../web/my/session/[name]/ContextBar.client";

/**
 * The pinned-context bar above the transcript.
 * Props: { teaser?: string, index?: number, open?: boolean }.
 * Toggling and scroll tracking stay in the session view; this mod is the
 * presentational region, exactly like ContextBar itself.
 */
export default function ContextBarMod({ props }: { props: Record<string, unknown> }) {
  const teaser = typeof props.teaser === "string" ? props.teaser : "";
  const index = typeof props.index === "number" ? props.index : 0;
  const open = props.open === true;
  const bar = teaser ? { index, teaser } : null;
  return <ContextBar bar={bar} open={open} onToggle={() => {}} />;
}
