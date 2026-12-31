import React, { useId, useState } from "react";

/** INFO: Must equal the number in the `line-clamp-6` class below, which Tailwind needs as a literal. */
const COLLAPSED_LINES = 6;
/** REASON: Six lines hold about 590 characters on the widest detail card; a lower limit shows a toggle that reveals nothing. */
const COLLAPSED_CHARS = 600;

/**
 * REASON: A long prompt is clamped to six lines and, when opened, scrolls inside its own box
 * so the rest of the detail page stays within reach.
 */
export default function WhatToDoText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const textId = useId();
  const lines = text.split("\n").length;
  const long = lines > COLLAPSED_LINES || text.length > COLLAPSED_CHARS;
  const textClass = "whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

  if (!long) return <div className={textClass}>{text}</div>;

  return (
    <div className="rounded-[12px] border border-border bg-shell p-3">
      <div
        id={textId}
        role={open ? "region" : undefined}
        aria-label={open ? "What to do, full text" : undefined}
        tabIndex={open ? 0 : undefined}
        className={`${textClass} ${open
          ? "max-h-[60vh] overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          : "line-clamp-6"}`}
      >
        {text}
      </div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={textId}
        onClick={() => setOpen(!open)}
        className="mt-2 cursor-pointer rounded-sm py-1 text-xs font-medium text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11"
      >
        {open ? "Show less" : lines > 1 ? `Show all ${lines} lines` : "Show all"}
      </button>
    </div>
  );
}
