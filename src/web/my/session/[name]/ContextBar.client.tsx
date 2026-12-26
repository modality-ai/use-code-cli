import { senderLabel } from "../../../../lib/message-sender";
import type { KeyboardEvent, ReactNode } from "react";

/** Pinned context indicator: most recent user entry fully scrolled past. */
export type BarState = { index: number; teaser: string } | null;

export interface ContextBarProps {
  bar: BarState;
  open: boolean;
  onToggle: () => void;
  /** Expanded pinned-message body (rendered inside the absolute panel). */
  children?: ReactNode;
}

/**
 * Sticky pinned-message bar above a session transcript. Presentational only:
 * visibility, aria state, and keyboard/click toggling live here; scroll
 * tracking and the `barOpen` state stay in SessionView.
 */
export default function ContextBar({
  bar,
  open,
  onToggle,
  children,
}: ContextBarProps) {
  return (
    <div
      id="context-bar"
      role="button"
      tabIndex={bar ? 0 : -1}
      aria-expanded={open}
      aria-label={bar ? `Pinned message: ${bar.teaser}` : "Pinned message"}
      className="p-1 bg-surface focus-visible:ring-accent-collaboration sticky top-0 z-10 flex h-8 max-lg:top-(--sidebar-pin-h) cursor-pointer items-baseline gap-2 text-sm shadow-md focus-visible:ring-2 focus-visible:outline-none"
      style={{ visibility: bar ? "visible" : "hidden" }}
      onClick={onToggle}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
    >
      <span className="text-accent-collaboration shrink-0 font-semibold">
        {senderLabel()}
      </span>
      <span className="text-text-muted min-w-0 flex-1 truncate font-normal">
        {bar ? bar.teaser : " "}
      </span>
      {open && children != null && (
        <div
          className="border-border bg-surface absolute top-full right-0 left-0 z-30 mt-1 overflow-auto rounded-sm border p-3 shadow-md"
          style={{ maxHeight: "50vh" }}
          onClick={(ev) => ev.stopPropagation()}
        >
          <div className="text-text-muted mb-1 text-xs tracking-wide uppercase">
            pinned message
          </div>
          {children}
        </div>
      )}
    </div>
  );
}
