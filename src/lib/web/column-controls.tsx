import React from "react";

/**
 * Controls shared by the app's columns: the right column on /my/addon
 * (RightColumn) and the left SideBarColumn (Phase 21). A plain module, not a
 * .client.tsx, so any column can import it without breaking hydration parity.
 */

/** Shared classes for the rail dividers (drag handles; they only show from lg up). */
export const dividerClass =
  "focus-visible:ring-focus hidden w-1.5 cursor-col-resize touch-none hover:bg-black/10 focus-visible:ring-2 focus-visible:outline-none lg:block";

/**
 * The phone tap target (44px) for a column's controls, on both columns (the
 * right one since T24). Below lg the target fills the strip edge to edge, so
 * its focus ring is drawn inset: an outer ring would be clipped by the
 * column's overflow-hidden. lg+ keeps the 24px controls.
 */
export const phoneTargetClass = "max-lg:h-11 max-lg:min-w-11 max-lg:ring-inset";

/** Shared classes for a column header's small icon controls. */
export const controlClass =
  "text-text-muted hover:text-text-primary focus-visible:ring-focus inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-sm px-1 leading-none focus-visible:ring-2 focus-visible:outline-none";

const ICON_PATHS = {
  // Chevron toward a line on the right: fold the panel into the rail.
  collapse: ["m4 3 3 3-3 3", "M9 3v6"],
  // The collapse icon mirrored: same edge bar, chevron pointing away from
  // it, so the pair reads as fold / unfold of the right edge.
  reopen: ["m6 3-3 3 3 3", "M9 3v6"],
  // The right pair mirrored for the left edge: chevron toward a left bar.
  "collapse-left": ["m8 3-3 3 3 3", "M3 3v6"],
  // ...and pointing away from it.
  "reopen-left": ["m5 3 3 3-3 3", "M3 3v6"],
  // Corners pushed outward: grow the panel.
  maximize: ["M2 5V2h3", "M10 5V2H7", "M2 7v3h3", "M10 7v3H7"],
  // Corners pulled inward: back to the previous size.
  restore: ["M2 2h3v3", "M10 2H7v3", "M2 10h3V7", "M10 10H7V7"],
} as const;

type IconName = keyof typeof ICON_PATHS;

/**
 * The column controls' icons, drawn inline in the app's own icon style (12px
 * grid, currentColor stroke) so they follow the text colour and the theme.
 * Decorative only: every control carries its own aria-label and title.
 *
 * Below lg every column stacks above the next, so both edge pairs turn
 * vertical: the left pair 90° clockwise, the right pair (T21) 90° the other
 * way. Both then draw the same icons, collapse a chevron up to a top bar and
 * reopen a chevron down away from it. maximize / restore never turn.
 */
export function Icon({ name }: { name: IconName }) {
  const turn =
    name === "collapse-left" || name === "reopen-left"
      ? " max-lg:rotate-90"
      : name === "collapse" || name === "reopen"
        ? " max-lg:-rotate-90"
        : "";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={"h-3 w-3" + turn}
    >
      {ICON_PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

interface ColumnToggleProps {
  /** The id of the hidden checkbox this control flips. */
  htmlFor: string;
  /** aria-label and title. */
  label: string;
  /** Written as data-<group>-toggle, the hook `focusNext` looks for. */
  toggle?: "collapse" | "reopen";
  /**
   * After the flip, focus `[data-<group>-toggle=<focusNext>]` inside the same
   * <aside>: the control just used goes `display: none`, which would drop
   * focus to <body>. Without JavaScript the toggle still works; only this
   * focus move is lost.
   */
  focusNext?: "collapse" | "reopen";
  /**
   * Which column's toggles these are (T17): "sidebar" (the default, the left
   * column) or "aside" (/my/addon's right column). Each group has its own
   * hook attribute, so a page holding both never mixes them up.
   */
  group?: "sidebar" | "aside";
  className?: string;
  children: React.ReactNode;
}

/**
 * The collapse / reopen control. It stays a <label for> the hidden checkbox so
 * it works with no client JavaScript, but a label is not keyboard operable on
 * its own: role, tabIndex and Enter/Space (which flip the checkbox) make it a
 * real control. The checkbox remains the single source of truth.
 */
export function ColumnToggle({ htmlFor, label, toggle, focusNext, group = "sidebar", className, children }: ColumnToggleProps) {
  const hook = `data-${group}-toggle`;
  const handOffFocus = (from: HTMLElement) => {
    if (!focusNext) return;
    const aside = from.closest("aside");
    const win = from.ownerDocument.defaultView;
    if (!aside || !win) return;
    win.requestAnimationFrame(() => {
      // preventScroll: below lg the column is position: sticky, and a plain
      // focus() scrolls the page to the column's in-flow spot (the top): a
      // toggle while scrolled threw the reader out of the page (T10).
      aside.querySelector<HTMLElement>(`[${hook}="${focusNext}"]`)?.focus({ preventScroll: true });
    });
  };
  // T14: a click flips the checkbox itself. The label's own activation also
  // FOCUSES the sr-only checkbox, and focusing it scrolled the page to the
  // checkbox's spot (350 -> 0 on a phone) before the handoff below could
  // run. A programmatic click() toggles it and fires its change (the cookie
  // write) without moving focus. Before hydration the label still toggles
  // natively; the checkbox is position: fixed so that focus can't scroll.
  // Capture phase: the label's activation must be cancelled before the event
  // reaches its target (browsers run it after dispatch either way; happy-dom
  // runs it at the target, before a bubble handler could cancel it).
  const onClick = (event: React.MouseEvent<HTMLLabelElement>) => {
    event.preventDefault();
    event.currentTarget.ownerDocument.getElementById(htmlFor)?.click();
    handOffFocus(event.currentTarget);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLLabelElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.currentTarget.ownerDocument.getElementById(htmlFor)?.click();
    handOffFocus(event.currentTarget);
  };
  return (
    <label
      htmlFor={htmlFor}
      role="button"
      tabIndex={0}
      aria-label={label}
      title={label}
      {...{ [hook]: toggle }}
      onKeyDown={onKeyDown}
      onClickCapture={onClick}
      // h-6 min-w-6: a 24px hit target, the accessible minimum.
      className={className ? `${controlClass} ${className}` : controlClass}
    >
      {children}
    </label>
  );
}
