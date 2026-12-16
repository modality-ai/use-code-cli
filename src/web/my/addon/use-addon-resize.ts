import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * /my/addon's behaviour: drag-to-resize for both rails, persisted widths, and
 * the aside's maximize / restore. The markup it drives lives in layout.tsx;
 * layout.tsx calls this hook and shares the state with the columns through
 * addon-resize-context.ts.
 *
 * The rails' widths are CSS variables on :root, --addon-nav-w and
 * --addon-aside-w (styles/index.css sets the defaults). Both rails are
 * reserved the SAME way, as body padding (left for the nav, right for the
 * aside), so the 60rem app column centers between them: dragging either rail
 * first takes the free margin beside main, half from each side, and only then
 * narrows main. Constraints: each column is clamped between a min and a max,
 * and the main column keeps a minimum width, so dragging one rail never
 * squeezes the other below its min or main to zero.
 *
 * Persistence: widths are saved in localStorage and restored on mount. They are
 * applied after mount (not during render), so server HTML and the first client
 * render match - no hydration mismatch, the defaults just settle into the saved
 * widths. Collapsed state is deliberately not persisted: it is a pure checkbox.
 *
 * Keyboard: the dividers are role="separator" with tabIndex, so Arrow keys
 * resize by 8px and Home resets to the default width.
 *
 * Only DRAGGING (and arrow keys) respects main's minimum; maximizing does not.
 */

export const NAV = { var: "--addon-nav-w", min: 80, max: 360, def: 112 };
// The aside may grow to most of the shell: its real max is the shell's width
// minus main's minimum and the gap (see clamp), which is only known in the
// browser, so this is a sanity bound and the divider's aria-valuemax is set
// after mount.
export const ASIDE = { var: "--addon-aside-w", min: 200, max: 4096, def: 288 };
export const MAIN_MIN = 320;
export const TOGGLE_ID = "addon-aside-toggle";
const KEY = "addon-column-widths";
const KEYBOARD_STEP = 8;

type Rail = "nav" | "aside";
const spec = (rail: Rail) => (rail === "nav" ? NAV : ASIDE);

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

export interface AddonResizeState {
  expanded: boolean;
  onToggleExpanded: () => void;
  onToggleChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
}

export function useAddonResize(): AddonResizeState {
  const widths = useRef<Record<Rail, number>>({ nav: NAV.def, aside: ASIDE.def });
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const apply = useCallback((rail: Rail, width: number) => {
    const { var: cssVar } = spec(rail);
    widths.current[rail] = width;
    // :root, so body (which reserves both rails) and the columns all see it.
    document.documentElement.style.setProperty(cssVar, `${width}px`);
    const divider = document.querySelector<HTMLElement>(`[data-resize="${rail}"]`);
    divider?.setAttribute("aria-valuenow", String(width));
  }, []);

  /**
   * The most a rail may take without taking main below its minimum. Both rails
   * are reserved the same way (body padding), so both dividers share the one
   * expression.
   */
  const budget = useCallback((rail: Rail): number => {
    const shell = document.querySelector<HTMLElement>("[data-addon-shell]");
    // clientWidth, not innerWidth: the vertical scrollbar is not usable space.
    if (!shell || document.documentElement.clientWidth < 1024) return Infinity;
    // Preferred: MEASURE main. Its border box (padding + border included;
    // margins, the shell's padding, the gap and the reservation's extra all
    // sit outside it) is what must stay >= MAIN_MIN, so the rail may grow by
    // exactly main's slack - whatever spacing anyone adds around main later.
    // Re-measured on every move, so a drag converges on the real limit.
    const main = document.querySelector<HTMLElement>("[data-column=main]");
    const mainWidth = main && !main.hidden ? main.getBoundingClientRect().width : 0;
    if (mainWidth > 0) return widths.current[rail] + mainWidth - MAIN_MIN;
    // Fallback when main is not laid out (maximized hides it; no layout in
    // tests): main fills the shell, so the shell's width estimates main's.
    return widths.current[rail] + shell.clientWidth - MAIN_MIN;
  }, []);

  /**
   * Clamp a proposed width to the rail's own range, then to the shell's
   * budget so main keeps its minimum. Below lg the rails stack and the aside
   * is hidden, so only the rail's own range applies.
   */
  const clamp = useCallback((rail: Rail, proposed: number): number => {
    const { min, max } = spec(rail);
    return Math.max(min, Math.min(max, proposed, budget(rail)));
  }, [budget]);

  /**
   * Maximize / restore. Maximized, the aside spans from the nav's right edge to
   * the viewport's - main included - in CSS (see the aside's classes in
   * layout.tsx), NOT a measured width: the aside is fixed to the viewport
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

  return { expanded, onToggleExpanded, onToggleChange };
}
