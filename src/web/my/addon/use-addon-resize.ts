import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAIN_MIN,
  announceRailChange,
  fitWidth,
  canMeasureRails,
  railReach,
  separatorMax,
  startRailDrag,
  watchRails,
} from "../../../lib/web/sidebar-resize";

/**
 * /my/addon's behaviour: drag-to-resize for the right column (the aside),
 * its persisted width, and its maximize / restore. The left column's resize
 * lives with SideBarColumn (lib/web/sidebar-resize.ts, Phase 21). layout.tsx
 * calls this hook and shares the state with the columns through
 * addon-resize-context.ts; the markup it drives is RightColumn's.
 *
 * The aside's width is the CSS variable --addon-aside-w on :root
 * (styles/index.css sets the default). It is reserved as body padding-right,
 * as the left column is as padding-left, so the 60rem app column centers
 * between them: dragging first takes the free margin beside main, half from
 * each side, and only then narrows main. The aside is clamped between a min
 * and a max, and main keeps a minimum width.
 *
 * Persistence: the width is saved in localStorage and restored on mount. It is
 * applied after mount (not during render), so server HTML and the first client
 * render match - no hydration mismatch, the default just settles into the saved
 * width. Collapsed state is deliberately not persisted: it is a pure checkbox.
 *
 * Keyboard: the divider is role="separator" with tabIndex, so Arrow keys
 * resize by 8px and Home resets to the default width.
 *
 * Only DRAGGING (and arrow keys) respects main's minimum; maximizing does not.
 */

// The aside may grow to most of the shell: its real max is where main reaches
// its minimum (see clamp), which is only known in the browser, so this is a
// sanity bound; the divider's aria-valuemax follows the real reach after mount
// (T34, syncValueMax).
export const ASIDE = { var: "--addon-aside-w", min: 200, max: 4096, def: 288 };
export const TOGGLE_ID = "addon-aside-toggle";
const KEY = "addon-column-widths";
const KEYBOARD_STEP = 8;

/** localStorage, or undefined when it is unavailable (SSR, private mode). */
function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function readSaved(): { aside?: number } {
  try {
    const parsed = JSON.parse(storage()?.getItem(KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function save(width: number): void {
  try {
    storage()?.setItem(KEY, JSON.stringify({ aside: width }));
  } catch {
    // Private mode / storage disabled: resizing still works for this page load.
  }
}

const asideDivider = () => document.querySelector<HTMLElement>('[data-resize="aside"]');

export interface AddonResizeState {
  expanded: boolean;
  onToggleExpanded: () => void;
  onToggleChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
}

export function useAddonResize(): AddonResizeState {
  /** The applied width (what --addon-aside-w shows now). */
  const asideWidth = useRef(ASIDE.def);
  /** T35: the user's chosen (and saved) width; a fit never changes it. */
  const chosen = useRef(ASIDE.def);
  const dragging = useRef(false);
  /** T35b: ends the drag in progress (detaches its listeners); null when none. */
  const endDrag = useRef<((keep: boolean) => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const apply = useCallback((width: number) => {
    asideWidth.current = width;
    // :root, so body (which reserves the rail) and the column both see it.
    document.documentElement.style.setProperty(ASIDE.var, `${width}px`);
    asideDivider()?.setAttribute("aria-valuenow", String(width));
  }, []);

  /** The most the aside may take without taking main below its minimum. */
  const budget = useCallback((): number => {
    const shell = document.querySelector<HTMLElement>("[data-addon-shell]");
    // T35c: the layout is the CSS breakpoint's call (scrollbar included);
    // the widths below still come from clientWidth (the scrollbar is not usable space).
    if (!shell || !canMeasureRails()) return Infinity;
    // First choice: the reach the fit uses, main's slack and the app column's
    // free margin together, so one big pointer jump lands on the real limit.
    const reach = railReach(asideWidth.current);
    if (reach !== null) return reach;
    // Else MEASURE main. Its border box (padding + border included;
    // margins, the shell's padding, the gap and the reservation's extra all
    // sit outside it) is what must stay >= MAIN_MIN, so the rail may grow by
    // exactly main's slack - whatever spacing anyone adds around main later.
    // Re-measured on every move, so a drag converges on the real limit.
    const main = document.querySelector<HTMLElement>("[data-column=main]");
    const mainWidth = main && !main.hidden ? main.getBoundingClientRect().width : 0;
    if (mainWidth > 0) return asideWidth.current + mainWidth - MAIN_MIN;
    // Fallback when main is not laid out (maximized hides it; no layout in
    // tests): main fills the shell, so the shell's width estimates main's.
    return asideWidth.current + shell.clientWidth - MAIN_MIN;
  }, []);

  /**
   * Clamp a proposed width to the aside's own range, then to the shell's
   * budget so main keeps its minimum. Below lg the columns stack, so only the
   * aside's own range applies.
   */
  const clamp = useCallback(
    (proposed: number): number => Math.max(ASIDE.min, Math.min(ASIDE.max, proposed, budget())),
    [budget],
  );

  /**
   * Maximize / restore. Maximized, the aside spans from the left column's edge to
   * the viewport's - main included - in CSS (see the aside's classes in
   * RightColumn.tsx), NOT a measured width: the aside is fixed to the viewport
   * while the shell sits inside the page padding, and hiding main drops its
   * scrollbar, so any width measured here is stale a frame later.
   * --addon-aside-w is untouched, so restore returns to the last width.
   */
  const onToggleExpanded = useCallback(() => {
    // Never enter maximize from the rail: the aside is 44px there, and the
    // collapsed checkbox would keep fighting the expanded width. Restoring
    // (already expanded) is always allowed.
    const toggle = document.getElementById(TOGGLE_ID) as HTMLInputElement | null;
    setExpanded((was) => (was ? false : toggle?.checked ? was : true));
  }, []);

  /**
   * Collapsing to the rail while maximized leaves maximize first, so main
   * comes back instead of the page going blank beside a 44px rail.
   */
  const onToggleChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      // Only when maximized: a plain collapse must not touch React state.
      if (event.currentTarget.checked && expanded) setExpanded(false);
    },
    [expanded],
  );

  /**
   * T35: shrink the applied width to the space there is (main keeps MAIN_MIN,
   * nothing overlaps, no sideways scroll), and grow it back up to the chosen
   * width when the space returns. This column gives way first: it fits to its
   * own reach, with the left column as it is. T34: aria-valuemax = that reach.
   * Nothing runs below lg, collapsed to the rail (the body then reserves 44px,
   * not this width), maximized (main is hidden) or mid-drag (the drag owns
   * the width); leaving those states re-fits (watchRails, the expanded effect).
   */
  const fit = useCallback(() => {
    const divider = asideDivider();
    if (!divider || !canMeasureRails()) return;
    if ((document.getElementById(TOGGLE_ID) as HTMLInputElement | null)?.checked) return;
    const before = railReach(asideWidth.current);
    if (before === null) return;
    if (!dragging.current) {
      const next = fitWidth(ASIDE, chosen.current, before);
      if (next !== asideWidth.current) {
        apply(next);
        announceRailChange();
      }
    }
    // Re-measured after a fit (the reach does not depend on this width, but the layout is fresh).
    const reach = railReach(asideWidth.current) ?? before;
    divider.setAttribute("aria-valuemax", String(separatorMax(ASIDE, asideWidth.current, reach)));
  }, [apply]);

  useEffect(() => {
    const saved = readSaved();
    if (typeof saved.aside === "number") {
      chosen.current = saved.aside;
      const before = asideWidth.current;
      apply(clamp(saved.aside));
      // T35d: the left column's limit counts this width (what it can yield),
      // and its effects ran first (a child): tell it.
      if (asideWidth.current !== before) announceRailChange();
    }
    setReady(true);
  }, [apply, clamp]);

  // The window, the left column and both collapse toggles reach it through
  // watchRails; restoring from maximized changes neither, so it re-fits on expanded.
  useEffect(() => watchRails(fit), [fit]);
  useEffect(() => {
    if (!expanded) fit();
  }, [expanded, fit]);

  useEffect(() => {
    if (!ready) return;
    const divider = asideDivider();
    if (!divider) return;

    const onPointerDown = (event: PointerEvent) =>
      startRailDrag(event, {
        handle: divider,
        dragging,
        endDrag,
        width: () => asideWidth.current,
        // The aside's handle is its left edge: dragging left widens it.
        onMove: (startWidth, dx) => apply(clamp(startWidth - dx)),
        onCommit: () => {
          chosen.current = asideWidth.current;
          save(asideWidth.current);
          announceRailChange();
        },
      });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        // Mirrored for the right edge: ArrowLeft widens, as dragging left does.
        const next = clamp(asideWidth.current + (event.key === "ArrowLeft" ? KEYBOARD_STEP : -KEYBOARD_STEP));
        // At a limit nothing changes, so the chosen width stays (as for a press without a move).
        if (next === asideWidth.current) return;
        chosen.current = next;
        apply(next);
        save(next);
        announceRailChange();
      } else if (event.key === "Home") {
        event.preventDefault();
        chosen.current = ASIDE.def;
        apply(ASIDE.def);
        save(ASIDE.def);
        announceRailChange();
      }
    };
    divider.addEventListener("pointerdown", onPointerDown);
    divider.addEventListener("keydown", onKeyDown);
    return () => {
      // T35b: unmounted mid-drag: no window listeners left behind.
      endDrag.current?.(false);
      divider.removeEventListener("pointerdown", onPointerDown);
      divider.removeEventListener("keydown", onKeyDown);
    };
  }, [ready, apply, clamp]);

  return { expanded, onToggleExpanded, onToggleChange };
}
