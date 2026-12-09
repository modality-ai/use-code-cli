import React from "react";

function dotLook(status?: string): string {
  switch (status) {
    case "busy":
      return "bg-accent-collaboration animate-pulse motion-reduce:animate-none";
    case "waiting":
      return "bg-orange";
    case "shell":
      return "border-2 border-dashed border-text-muted bg-surface";
    default:
      return "border-2 border-text-muted bg-surface";
  }
}

/** Status dot overlay: shape + colour, always paired with a word elsewhere. */
function StatusDot({ status, current = false, po = false }: { status?: string; current?: boolean; po?: boolean }) {
  // Ring in the enclosing fill: current (teal-soft) wins over PO (po-soft).
  const ring = current ? "ring-teal-soft" : po ? "ring-po-soft" : "ring-surface";
  const base = `absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ${ring} `;
  return <span data-status-dot={status || "unknown"} className={base + dotLook(status)} />;
}

/**
 * Session avatar: the hero's initial (no emoji map), or a dashed `>_`
 * circle when the session has no hero. Decorative: the accessible name lives
 * on the enclosing link. `po` owns the fill (violet) even when current.
 */
export default function Avatar({
  hero,
  status,
  current = false,
  po = false,
  size = "sm",
}: {
  hero?: string | null;
  status?: string;
  current?: boolean;
  po?: boolean;
  size?: "sm" | "lg";
}) {
  const dim = size === "lg" ? "size-11 text-lg" : "size-8 text-sm";
  const initial = String(hero || "").trim().charAt(0).toUpperCase();
  if (!initial) {
    return (
      <span
        aria-hidden="true"
        className={`relative flex ${dim} shrink-0 items-center justify-center rounded-full border border-dashed border-text-muted/60 font-code !text-xs text-text-muted`}
      >
        &gt;_
        <StatusDot status={status} current={current} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={
        `relative flex ${dim} shrink-0 items-center justify-center rounded-full font-display font-semibold ` +
        (po ? "bg-accent-po text-surface" : current ? "bg-accent-collaboration text-surface" : "bg-shell text-text-primary")
      }
    >
      {initial}
      <StatusDot status={status} current={current} po={po} />
    </span>
  );
}
