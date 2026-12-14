import React from "react";
import { PageSlotsContext } from "../lib/web/layout-screen";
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
  // The page's bar is live (it follows scrolling and expands the entry), so
  // when the page provides it this block is its slot; the presentational
  // fallback below is for a layout rendered without a page.
  const slots = React.useContext(PageSlotsContext);
  const slot = slots["context-bar"];
  if (slot) return <>{slot}</>;
  const bar = teaser ? { index, teaser } : null;
  return <ContextBar bar={bar} open={open} onToggle={() => {}} />;
}
