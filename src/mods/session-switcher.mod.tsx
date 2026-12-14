import React from "react";
import SwitcherStrip from "../web/my/session/[name]/SwitcherStrip.client";

/**
 * The same-project chip strip above the composer.
 * Props: { chips?: { name: string, status?: string }[], expanded?: boolean }.
 *
 * Chips are plain objects from the layout; the strip's interaction callbacks
 * are no-ops in the preview.
 */
export default function SessionSwitcherMod({ props }: { props: Record<string, unknown> }) {
  const chips = Array.isArray(props.chips)
    ? (props.chips as Record<string, unknown>[]).filter((c) => c && typeof c.name === "string")
    : [];
  const list = chips.map((c, i) => ({
    name: String(c.name),
    status: typeof c.status === "string" ? c.status : "idle",
    online: c.online !== false,
    updatedAt: Number(c.updatedAt ?? 0),
    sessionId: String(c.sessionId ?? `chip-${i}`),
    cwd: typeof c.cwd === "string" ? c.cwd : "",
  }));
  const cur = { name: chips.length ? String(chips[0]!.name) : "", sessionId: null };
  const state = { phase: "ready", list, error: null } as never;
  return (
    <SwitcherStrip
      list={list as never}
      cur={cur as never}
      state={state}
      now={null}
      expanded={props.expanded === true}
      onOpen={() => {}}
    />
  );
}
