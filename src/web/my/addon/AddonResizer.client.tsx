"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";

/**
 * /my/addon: the three-column shell, plus drag-to-resize for its two rails.
 *
 * This is the route's client root: page.tsx returns it directly (the same
 * shape as every other client route), so what the server renders at #root is
 * exactly what hydrates there.
 *
 * Geometry follows the session page's shell exactly:
 * - the left column is the app's real SideNav rail (fixed at lg, a horizontal
 *   top bar below lg - its own max-lg classes do that),
 * - the main column takes the leftover width,
 * - the right region is a fixed-width aside that only exists from lg up, the
 *   same breakpoint at which the rail becomes vertical (1024px).
 *
 * The rails' widths are CSS variables: --addon-nav-w on :root (styles/index.css
 * also sets the default and the nav's width, since the rail is outside this
 * shell) and --addon-aside-w on the shell. Each is written where its column can
 * see it. Constraints: each column is clamped between a min and a max, and the
 * main column keeps a minimum width, so dragging one rail never squeezes the
 * other below its min or main to zero.
 *
 * Persistence: widths are saved in localStorage and restored on mount. They are
 * applied after mount (not during render), so server HTML and the first client
 * render match - no hydration mismatch, the defaults just settle into the saved
 * widths.
 *
 * Keyboard: the dividers are role="separator" with tabIndex, so Arrow keys
 * resize by 8px and Home resets to the default width.
 *
 * The right column COLLAPSES TO A RAIL, never to nothing: the checkbox (hidden,
 * labelled "Toggle right panel") is the only state, and the aside narrows to
 * the rail's 44px instead of disappearing. The collapse control in the header
 * and the reopen control on the rail are both <label for> that checkbox, so
 * both directions work with no client JavaScript; the checkbox is unchecked,
 * so the browser keeps the state. The width variable is untouched while
 * collapsed, so reopening returns to the LAST width (including a dragged or
 * expanded one), not the default. Collapsed state is deliberately not
 * persisted: it is a pure checkbox, and widths stay the only saved state.
 * Below lg the aside is hidden anyway, so the controls only show from lg up.
 *
 * The maximize button in the aside header expands it to nearly the full page
 * (stopping short of the nav rail and leaving main its minimum) and the
 * restore button returns to the width it had before - the same resize,
 * without dragging.
 *
 * Every column is deliberately EMPTY: borders, backgrounds and scroll regions
 * only, with a short label to identify each one. No session data, transcript,
 * composer or statusbar content is rendered here.
 */

const NAV = { var: "--addon-nav-w", min: 80, max: 360, def: 112 };
// The aside may grow to most of the page: its real max is the viewport minus
// the nav and main's minimum (see clamp), which is only known in the browser,
// so this is a sanity bound and the divider's aria-valuemax is set after mount.
const ASIDE = { var: "--addon-aside-w", min: 200, max: 4096, def: 288 };
const KEY = "addon-column-widths";
const MAIN_MIN = 320;
/**
 * Expanded, the aside fills the page from just right of the nav rail to the
 * right edge: the rail stays visible and usable, and the aside's own header
 * controls stay on screen (pinned to the right edge, they would otherwise be
 * pushed out of view). Main sits underneath - the aside is fixed and out of
 * flow - so no width is reserved for it.
 */
const EXPANDED_GAP = 16;
const KEYBOARD_STEP = 8;
const TOGGLE_ID = "addon-aside-toggle";

type Rail = "nav" | "aside";
const spec = (rail: Rail) => (rail === "nav" ? NAV : ASIDE);

/**
 * Where a rail's width variable is written: :root for the nav (the rail is
 * outside this shell), the shell itself for the aside.
 */
function hostOf(rail: Rail): HTMLElement | null {
  return rail === "nav"
    ? document.documentElement
    : document.querySelector<HTMLElement>("[data-addon-shell]");
}

const dividerClass =
  "focus-visible:ring-focus hidden w-1.5 cursor-col-resize touch-none hover:bg-black/10 focus-visible:ring-2 focus-visible:outline-none lg:block";

/** localStorage, or undefined when it is unavailable (SSR, private mode). */
function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function readSaved(): Partial<Record<Rail, number>> {
  try {
    const parsed = JSON.parse(storage()?.getItem(KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function save(rail: Rail, width: number): void {
  try {
    storage()?.setItem(KEY, JSON.stringify({ ...readSaved(), [rail]: width }));
  } catch {
    // Private mode / storage disabled: resizing still works for this page load.
  }
}

/**
 * The panel controls' icons, drawn inline in the app's own icon style (12px
 * grid, currentColor stroke) so they follow the text colour and the theme.
 * Decorative only: every control carries its own aria-label and title.
 */
function Icon({ name }: { name: "collapse" | "reopen" | "maximize" | "restore" }) {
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
function AsideToggle({ label, children }: { label: string; children: React.ReactNode }) {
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
      className="text-text-muted hover:text-text-primary focus-visible:ring-focus inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-sm px-1 leading-none focus-visible:ring-2 focus-visible:outline-none"
    >
      {children}
    </label>
  );
}

export default function AddonResizer() {
  const widths = useRef<Record<Rail, number>>({ nav: NAV.def, aside: ASIDE.def });
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  /** Width before expanding, so the button restores exactly what was there. */
  const restoreWidth = useRef<number | null>(null);

  const apply = useCallback((rail: Rail, width: number) => {
    const host = hostOf(rail);
    if (!host) return;
    const { var: cssVar } = spec(rail);
    widths.current[rail] = width;
    host.style.setProperty(cssVar, `${width}px`);
    const divider = document.querySelector<HTMLElement>(`[data-resize="${rail}"]`);
    divider?.setAttribute("aria-valuenow", String(width));
  }, []);

  /**
   * Clamp a proposed width to the rail's own range, then to the viewport so a
   * rail can never be wider than the page and main keeps its minimum. Both
   * rails are bounded by the same budget: main must stay usable no matter
   * which divider is dragged (the shell reserves the aside's width, so a wide
   * aside squeezes main too, even though the aside itself is out of flow).
   */
  const clamp = useCallback((rail: Rail, proposed: number): number => {
    const { min, max } = spec(rail);
    const shell = document.querySelector<HTMLElement>("[data-addon-shell]");
    // clientWidth, not innerWidth: the vertical scrollbar is not usable space.
    const vw = document.documentElement.clientWidth;
    const other = rail === "nav" ? widths.current.aside : widths.current.nav;
    if (shell && vw >= 1024) {
      const budget = vw - other - MAIN_MIN;
      return Math.max(min, Math.min(max, proposed, budget));
    }
    return Math.max(min, Math.min(max, proposed));
  }, []);

  /**
   * The width the aside takes when expanded: everything right of the nav
   * rail, minus a gap. Never below the rail's own min.
   */
  const expandedWidth = useCallback((): number => {
    const vw = document.documentElement.clientWidth;
    if (vw < 1024) return spec("aside").max;
    const budget = vw - widths.current.nav - EXPANDED_GAP;
    return Math.max(ASIDE.min, Math.min(ASIDE.max, budget));
  }, []);

  /**
   * Fill the page with the aside, or go back to the width before that. The
   * functional update matters: two clicks in one tick must not both read the
   * state from the render before them.
   */
  const toggleExpanded = useCallback(() => {
    setExpanded((wasExpanded) => {
      if (wasExpanded) {
        const width = restoreWidth.current;
        restoreWidth.current = null;
        if (width !== null) apply("aside", clamp("aside", width));
      } else {
        restoreWidth.current = widths.current.aside;
        apply("aside", expandedWidth());
      }
      return !wasExpanded;
    });
  }, [apply, clamp, expandedWidth]);

  useEffect(() => {
    const saved = readSaved();
    if (typeof saved.nav === "number") apply("nav", clamp("nav", saved.nav));
    if (typeof saved.aside === "number") apply("aside", clamp("aside", saved.aside));
    // The aside's real maximum depends on the viewport; it is only known here.
    document
      .querySelector<HTMLElement>('[data-resize="aside"]')
      ?.setAttribute("aria-valuemax", String(Math.round(document.documentElement.clientWidth)));
    setReady(true);
  }, [apply, clamp]);

  useEffect(() => {
    if (!ready) return;
    const dividers = [...document.querySelectorAll<HTMLElement>("[data-resize]")];
    const cleanups: Array<() => void> = [];

    for (const divider of dividers) {
      const rail = divider.dataset.resize as Rail;
      const onPointerDown = (event: PointerEvent) => {
        // The dividers only exist at lg (the rails are stacked below it).
        if (window.innerWidth < 1024) return;
        event.preventDefault();
        // Capture keeps the drag going when the pointer leaves the divider,
        // but it throws for a pointer that is not active - never let that
        // abort the drag itself.
        try {
          divider.setPointerCapture?.(event.pointerId);
        } catch {
          // No capture: moves are still tracked on the window below.
        }
        const startX = event.clientX;
        const startW = widths.current[rail];
        const onMove = (move: PointerEvent) => {
          const delta = move.clientX - startX;
          // Dragging the left rail's right edge right widens it; the right
          // rail's left edge moves the opposite way.
          apply(rail, clamp(rail, startW + (rail === "nav" ? delta : -delta)));
        };
        const onUp = () => {
          save(rail, widths.current[rail]);
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          try {
            divider.releasePointerCapture?.(event.pointerId);
          } catch {
            // Nothing was captured.
          }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        const { def } = spec(rail);
        const current = widths.current[rail];
        if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          event.preventDefault();
          const step = event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP;
          const next = clamp(rail, current + (rail === "nav" ? step : -step));
          apply(rail, next);
          save(rail, next);
        } else if (event.key === "Home") {
          event.preventDefault();
          apply(rail, def);
          save(rail, def);
        }
      };
      divider.addEventListener("pointerdown", onPointerDown);
      divider.addEventListener("keydown", onKeyDown);
      cleanups.push(() => {
        divider.removeEventListener("pointerdown", onPointerDown);
        divider.removeEventListener("keydown", onKeyDown);
      });
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [ready, apply, clamp]);

  return (
    <div
      data-addon-shell=""
      // --addon-aside-w is the aside's width AND the space it reserves at lg:
      // it is fixed there, so it leaves the flow and main would run underneath
      // it. Resizing the rail moves both. When the aside is collapsed to its
      // rail (checkbox checked) the reservation shrinks to the rail width
      // (2.75rem = 44px) plus the gap. The width default lives in :root
      // (styles/index.css); apply() overrides it inline after mount.
      className="flex min-h-[calc(100dvh-6rem)] flex-col gap-3 lg:flex-row lg:gap-4 lg:pr-[calc(var(--addon-aside-w)+1rem)] has-checked:lg:pr-[calc(2.75rem+1rem)]"
    >
      {/* The nav rail is fixed and lives outside this shell (AppShell renders
          it), so its divider is fixed too, at the rail's right edge. */}
      <div
        data-resize="nav"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize navigation"
        aria-valuemin={NAV.min}
        aria-valuemax={NAV.max}
        aria-valuenow={NAV.def}
        tabIndex={0}
        title="Drag to resize"
        className={`${dividerClass} fixed top-0 bottom-0 left-(--addon-nav-w) z-20`}
      />
      <main
        data-column="main"
        // The same minimum the rails clamp against, enforced on main itself:
        // neither rail can squeeze it below this, whatever wrote the widths.
        style={{ minWidth: MAIN_MIN }}
        className="border-border bg-surface min-h-0 flex-1 overflow-auto rounded-sm border p-3"
      >
        <span className="text-text-muted block min-h-[600rem] text-xs tracking-wide uppercase">
          Main
        </span>
      </main>
      <aside
        data-column="aside"
        aria-label="Right region"
        // fixed from lg up: pinned to the right edge, full height, and the only
        // thing that scrolls on its own (overflow-y-auto). Collapsed (checkbox
        // checked) it narrows to the rail instead of disappearing; the width
        // variable is untouched, so reopening restores the last width.
        className="border-border bg-surface hidden min-h-0 w-(--addon-aside-w) shrink-0 overflow-y-auto rounded-sm border p-3 has-checked:lg:w-11 has-checked:lg:p-0 lg:fixed lg:top-0 lg:right-0 lg:bottom-0 lg:z-10 lg:block lg:h-dvh"
      >
        {/* First child: the state both directions share, and the peer every
            part below reacts to. It is a checkbox, so the browser keeps the
            state and it works with no client JavaScript. */}
        <input
          id={TOGGLE_ID}
          type="checkbox"
          className="peer sr-only"
          aria-label="Toggle right panel"
        />
        <div
          data-resize="aside"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize right panel"
          aria-valuemin={ASIDE.min}
          aria-valuemax={ASIDE.max}
          aria-valuenow={ASIDE.def}
          tabIndex={0}
          title="Drag to resize"
          className={`${dividerClass} absolute top-0 bottom-0 left-0 peer-checked:hidden`}
        />
        <div data-aside-header="" className="peer-checked:hidden">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-text-muted text-xs tracking-wide uppercase">
              Right
            </span>
            <span className="flex items-center gap-1">
              <button
                type="button"
                data-expand-aside=""
                onClick={toggleExpanded}
                aria-expanded={expanded}
                aria-label={expanded ? "Restore right panel width" : "Expand right panel to full width"}
                className="text-text-muted hover:text-text-primary focus-visible:ring-focus inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-sm px-1 leading-none focus-visible:ring-2 focus-visible:outline-none"
                title={expanded ? "Restore right panel width" : "Expand right panel to full width"}
              >
                <Icon name={expanded ? "restore" : "maximize"} />
              </button>
              <AsideToggle label="Collapse right panel">
                <Icon name="collapse" />
              </AsideToggle>
            </span>
          </div>
        </div>
        {/* The rail: what a collapsed column leaves behind. Same checkbox, so
            reopening is one click - or Enter/Space - and needs no JavaScript
            to remember the width. */}
        <div
          data-aside-rail=""
          className="hidden w-full flex-col items-center gap-2 pt-2 peer-checked:flex"
        >
          {/* The edge handle: a grip line at the rail's edge. */}
          <span aria-hidden="true" className="bg-border h-6 w-px" />
          <AsideToggle label="Expand right panel">
            <Icon name="reopen" />
          </AsideToggle>
        </div>
      </aside>
    </div>
  );
}
