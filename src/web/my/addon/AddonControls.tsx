import React from "react";
import { TOGGLE_ID } from "./use-addon-resize";

/** Shared classes for both rail dividers (they only show from lg up). */
export const dividerClass =
  "focus-visible:ring-focus hidden w-1.5 cursor-col-resize touch-none hover:bg-black/10 focus-visible:ring-2 focus-visible:outline-none lg:block";

/** Shared classes for the aside header's small icon controls. */
export const controlClass =
  "text-text-muted hover:text-text-primary focus-visible:ring-focus inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-sm px-1 leading-none focus-visible:ring-2 focus-visible:outline-none";

/**
 * The panel controls' icons, drawn inline in the app's own icon style (12px
 * grid, currentColor stroke) so they follow the text colour and the theme.
 * Decorative only: every control carries its own aria-label and title.
 */
export function Icon({ name }: { name: "collapse" | "reopen" | "maximize" | "restore" }) {
  const paths = {
    // Chevron toward a line on the right: fold the panel into the rail.
    collapse: ["m4 3 3 3-3 3", "M9 3v6"],
    // The collapse icon mirrored: same edge bar, chevron pointing away from
    // it, so the pair reads as fold / unfold of the right edge.
    reopen: ["m6 3-3 3 3 3", "M9 3v6"],
    // Corners pushed outward: grow the panel.
    maximize: ["M2 5V2h3", "M10 5V2H7", "M2 7v3h3", "M10 7v3H7"],
    // Corners pulled inward: back to the previous size.
    restore: ["M2 2h3v3", "M10 2H7v3", "M2 10h3V7", "M10 10H7V7"],
  } as const;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-3 w-3"
    >
      {paths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/**
 * The collapse / reopen control. It stays a <label for> the hidden checkbox so
 * it works with no client JavaScript, but a label is not keyboard operable on
 * its own: role, tabIndex and Enter/Space (which flip the checkbox) make it a
 * real control. The checkbox remains the single source of truth.
 */
export function AsideToggle({ label, children }: { label: string; children: React.ReactNode }) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLLabelElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.currentTarget.ownerDocument.getElementById(TOGGLE_ID)?.click();
  };
  return (
    <label
      htmlFor={TOGGLE_ID}
      role="button"
      tabIndex={0}
      aria-label={label}
      title={label}
      onKeyDown={onKeyDown}
      // h-6 min-w-6: a 24px hit target, the accessible minimum.
      className={controlClass}
    >
      {children}
    </label>
  );
}
