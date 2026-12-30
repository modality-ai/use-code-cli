import type React from "react";
import { useCallback, useEffect, useRef } from "react";
import { SIDEBAR_TOGGLE_ID } from "./sidebar-state";

/**
 * Drag-to-resize for the left SideBarColumn (Phase 21 §6): the nav half of
 * addon's use-addon-resize.ts, now on every page and scoped to the one handle
 * it is given.
 *
 * The width is the CSS variable --sidebar-w on :root (styles/index.css sets
 * the 112px default), so body's reservation and the column both follow it.
 * It is saved in localStorage under ucc:sidebar-w:v1 and applied after mount,
 * never during render, so server HTML and the first client render match: the
 * default just settles into the saved width.
 *
 * Two columns can be mounted at once (the hidden default and a page's own).
 * They share one state (`shared`): the hidden one's handle gets no pointer or
 * key events, but its fit still runs, and with a width of its own it would put
 * a stale one back. Each writes the aria values on its own handle.
 *
 * Keyboard: the handle is role="separator" with tabIndex; ArrowRight widens by
 * 8px, ArrowLeft narrows by 8px, Home resets to 112.
 */

export const SIDEBAR = { var: "--sidebar-w", min: 80, max: 360, def: 112 };
/** The page's main column never goes below this while a rail is dragged. */
export const MAIN_MIN = 320;
export const SIDEBAR_WIDTH_KEY = "ucc:sidebar-w:v1";
const KEYBOARD_STEP = 8;

/**
 * T35: the room main and the free margin beside the app column have together:
 * body's content box (the viewport less both rails, which are body padding)
 * less every space between it and main - #root's padding and border (its auto
 * margins ARE the free margin, so they count as room), the padding, border and
 * margins of each wrapper (the shell) and main's own margins.
 *
 * Arithmetic, not main's measured width: main holds min-width MAIN_MIN and the
 * boxes around it stop at 0, so under a rail that is too wide every measured
 * box saturates and would hide the shortfall. This can go negative; that is
 * exactly how much too wide the rails are. Pages without #root around main:
 * main's own width (they have no wide rail on its right).
 */
function mainRoom(main: HTMLElement): number {
  const app = document.getElementById("root");
  if (!app || !app.contains(main)) return main.getBoundingClientRect().width;
  // Not laid out (no layout yet, or display:none): no measurement.
  if (!(app.getBoundingClientRect().width > 0)) return 0;
  const px = (value: string) => parseFloat(value) || 0;
  const own = window.getComputedStyle(main);
  let chrome = px(own.marginLeft) + px(own.marginRight);
  for (let el = main.parentElement; el; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    chrome += px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth);
    if (el === app) break;
    chrome += px(style.marginLeft) + px(style.marginRight);
  }
  const body = document.body;
  const box = window.getComputedStyle(body);
  return body.clientWidth - px(box.paddingLeft) - px(box.paddingRight) - chrome;
}

/**
 * T34: how wide a rail now `width` wide can really be: until main reaches
 * MAIN_MIN, after the app column's free margin is used up. null when main is
 * not laid out (none on the page, hidden while maximized, or no layout): a
 * width measured then would be nonsense, so the caller keeps what it has.
 */
export function railReach(width: number): number | null {
  const main = document.querySelector<HTMLElement>("[data-column=main]");
  if (!main || main.hidden) return null;
  const room = mainRoom(main);
  if (room === 0 || !Number.isFinite(room)) return null;
  return width + room - MAIN_MIN;
}

/**
 * T35: the width a rail shows: the user's chosen width, down to the reach
 * when the space is short, never below the rail's own minimum.
 */
export function fitWidth(range: { min: number; max: number }, chosen: number, reach: number): number {
  const limit = Number.isNaN(reach) ? chosen : Math.floor(reach);
  return Math.max(range.min, Math.min(range.max, chosen, limit));
}

/**
 * T35: what /my/addon's right column can still give up (its width above its
 * own minimum), read from its divider; 0 when it is collapsed, maximized or
 * not on the page. The right column gives way first: the left one may count on
 * this before it shrinks itself.
 */
function rightRailYield(): number {
  const divider = document.querySelector<HTMLElement>('[data-resize="aside"]');
  const collapsed = (document.getElementById("addon-aside-toggle") as HTMLInputElement | null)?.checked;
  // (A hidden divider = maximized: the aside covers main, nothing to yield.)
  if (!divider || divider.hidden || collapsed) return 0;
  // T35d: only where the right column's fit can see a shortfall (main inside
  // #root, the arithmetic mainRoom): it must shrink by what the left takes.
  const main = document.querySelector<HTMLElement>("[data-column=main]");
  if (!main || !document.getElementById("root")?.contains(main)) return 0;
  const now = Number(divider.getAttribute("aria-valuenow"));
  const min = Number(divider.getAttribute("aria-valuemin"));
  return Number.isFinite(now) && Number.isFinite(min) ? Math.max(0, now - min) : 0;
}

/**
 * T35c: the CSS lg breakpoint, as Tailwind writes it (--breakpoint-lg: 64rem).
 * A media query's width includes the vertical scrollbar; clientWidth does not.
 */
export const DESKTOP_QUERY = "(min-width: 64rem)";

/**
 * T35c: whether the page shows the desktop layout (fixed rails, drag handles).
 * It asks the same media query the CSS uses, so the two agree to the pixel: a
 * clientWidth test was off by the scrollbar (1024 to 1038 showed the desktop
 * layout with no fitting). Without matchMedia: innerWidth, which also includes
 * the scrollbar. Widths for the arithmetic still come from clientWidth.
 */
export function isDesktopLayout(): boolean {
  if (typeof window.matchMedia === "function") return window.matchMedia(DESKTOP_QUERY).matches;
  return window.innerWidth >= 1024;
}

/**
 * T35c: whether the rails can be measured now: the desktop layout, and a page
 * that has been laid out (clientWidth 0 = no layout yet, nothing to measure).
 */
export function canMeasureRails(): boolean {
  return isDesktopLayout() && document.documentElement.clientWidth > 0;
}

/** T35: a rail's width really changed (drag end, keys, Home, or a fit): the other rail re-fits. */
export const RAIL_CHANGE = "ucc:rail-change";
export function announceRailChange(): void {
  // window.Event: the page's own constructor (the same object in a browser;
  // a test DOM's window has its own, and refuses a foreign Event).
  window.dispatchEvent(new window.Event(RAIL_CHANGE));
}

/**
 * T34: the separator's aria-valuemax: the reach within the rail's own range,
 * never below aria-valuemin or the current aria-valuenow (a window that shrank
 * under a wide rail leaves it wider than its new reach until it is dragged).
 */
export function separatorMax(range: { min: number; max: number }, now: number, reach: number): number {
  const max = Math.max(range.min, now, Math.min(range.max, reach));
  return Math.round(Number.isFinite(max) ? max : range.max);
}

/**
 * T34/T35: re-fit a rail (its width and aria-valuemax) whenever the space it
 * has may have changed. Runs once now, then on:
 * - a ResizeObserver on <html>: its box is the viewport less the scrollbar,
 *   which body padding (a rail's width) never changes, so fitting cannot
 *   re-trigger it (no feedback loop, no "ResizeObserver loop" error);
 *   window resize too, where ResizeObserver is missing;
 * - RAIL_CHANGE: the other rail's width changed;
 * - a change of either collapse checkbox (#sidebar-toggle, #addon-aside-toggle);
 * - T35c: DESKTOP_QUERY flipping, whether that comes before or after the
 *   size events of the same resize (each fit re-reads both, so order is moot).
 * A fit runs synchronously, before paint: no frame shows the overlap.
 */
export function watchRails(fit: () => void): () => void {
  // A fit reads the page's dividers and writes :root, so a callback already
  // queued when the rail unmounts (ResizeObserver delivers later) must not run:
  // it would apply this rail's widths over whatever is mounted next.
  let alive = true;
  const run = () => {
    if (alive) fit();
  };
  run();
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(run) : null;
  observer?.observe(document.documentElement);
  const onToggle = (event: Event) => {
    const id = (event.target as Element | null)?.id;
    if (id === SIDEBAR_TOGGLE_ID || id === "addon-aside-toggle") run();
  };
  const desktop = typeof window.matchMedia === "function" ? window.matchMedia(DESKTOP_QUERY) : null;
  window.addEventListener("resize", run);
  window.addEventListener(RAIL_CHANGE, run);
  document.addEventListener("change", onToggle);
  desktop?.addEventListener?.("change", run);
  return () => {
    alive = false;
    desktop?.removeEventListener?.("change", run);
    observer?.disconnect();
    window.removeEventListener("resize", run);
    window.removeEventListener(RAIL_CHANGE, run);
    document.removeEventListener("change", onToggle);
  };
}

/** localStorage, or undefined when it is unavailable (SSR, private mode). */
function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** The saved width, or undefined (none, unreadable, or storage disabled): the default width stands. */
function readSidebarWidth(): number | undefined {
  try {
    const raw = storage()?.getItem(SIDEBAR_WIDTH_KEY) ?? null;
    if (raw === null) return undefined;
    const saved = Number(raw);
    return Number.isFinite(saved) ? saved : undefined;
  } catch {
    return undefined;
  }
}

function saveSidebarWidth(width: number): void {
  try {
    storage()?.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Private mode / storage disabled: resizing still works for this page load.
  }
}

interface RailDrag {
  handle: HTMLElement;
  dragging: React.RefObject<boolean>;
  /** T35b: ends the drag in progress (detaches its listeners); null when none. */
  endDrag: React.RefObject<((keep: boolean) => void) | null>;
  /** The applied width now. */
  width: () => number;
  /** The pointer is `dx` px right of the press, which started at `startWidth`. */
  onMove: (startWidth: number, dx: number) => void;
  /** The drag ended with a new width: save it. */
  onCommit: () => void;
}

/** Starts a rail's drag on a pointerdown on its handle (this column's, or /my/addon's right one). */
export function startRailDrag(event: PointerEvent, { handle, dragging, endDrag, width, onMove, onCommit }: RailDrag): void {
  // The handles only exist at lg (the columns are stacked below it).
  if (!isDesktopLayout()) return;
  event.preventDefault();
  // Capture keeps the drag going when the pointer leaves the handle, but
  // it throws for a pointer that is not active: never abort the drag.
  try {
    handle.setPointerCapture?.(event.pointerId);
  } catch {
    // No capture: moves are still tracked on the window below.
  }
  // T35b: one drag at a time; a second press ends the first as it stands.
  endDrag.current?.(true);
  dragging.current = true;
  const startX = event.clientX;
  const startWidth = width();
  // Only the pointer that pressed the handle: a second finger's events reach the window too.
  const own = (e: PointerEvent) => e.pointerId === event.pointerId;
  const move = (e: PointerEvent) => {
    if (own(e)) onMove(startWidth, e.clientX - startX);
  };
  /**
   * T35b: the one way a drag ends - pointerup, pointercancel (a touch or pen
   * gesture, a system interruption: pointerup then never comes), a new
   * press, or unmount (keep false: nothing is saved). Listeners go first, so
   * nothing after this can leave the drag attached. A press that never
   * changed the width saves nothing: the chosen width stays, and a fit that
   * had narrowed it keeps doing so.
   */
  const end = (keep: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", release);
    endDrag.current = null;
    dragging.current = false;
    try {
      handle.releasePointerCapture?.(event.pointerId);
    } catch {
      // Nothing was captured.
    }
    if (keep && width() !== startWidth) onCommit();
  };
  const release = (e: PointerEvent) => {
    if (own(e)) end(true);
  };
  endDrag.current = end;
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
}

/** The left column's state, one for every mounted SideBarColumn; reset when the last one unmounts. */
const shared = {
  columns: 0,
  /** The applied width (what --sidebar-w shows now). */
  width: { current: SIDEBAR.def },
  /** T35: the user's chosen (and saved) width; a fit never changes it. */
  chosen: { current: SIDEBAR.def },
  dragging: { current: false },
};

export function useSidebarResize(handleRef: React.RefObject<HTMLElement | null>): void {
  const { width, chosen, dragging } = shared;
  /** T35b: ends the drag in progress (detaches its listeners); null when none. */
  const endDrag = useRef<((keep: boolean) => void) | null>(null);

  const apply = useCallback(
    (next: number) => {
      width.current = next;
      document.documentElement.style.setProperty(SIDEBAR.var, `${next}px`);
      handleRef.current?.setAttribute("aria-valuenow", String(next));
    },
    [handleRef],
  );

  /** The most the column may take without taking main below its minimum. */
  const budget = useCallback((): number => {
    const root = document.documentElement;
    // Below lg the column is in the flow and has no handle: own range only.
    if (!canMeasureRails()) return Infinity;
    // Preferred, where the page has one (addon): MEASURE main, so the column
    // may grow by exactly main's slack.
    const main = document.querySelector<HTMLElement>("[data-column=main]");
    const mainWidth = main && !main.hidden ? main.getBoundingClientRect().width : 0;
    if (mainWidth > 0) return width.current + mainWidth - MAIN_MIN;
    // Every other page: the viewport less the right reservation and main's minimum.
    const padRight = parseFloat(window.getComputedStyle(document.body).paddingRight) || 0;
    return root.clientWidth - padRight - MAIN_MIN;
  }, []);

  /** Pages without a main column (or addon maximized): what the budget allows. */
  const reach = useCallback(() => railReach(width.current) ?? budget(), [budget]);

  /**
   * T35d: the widest this column may be: main's slack (and the app column's
   * free margin) plus what /my/addon's right column can still give up, down to
   * its minimum. The right column gives way first, also when the USER widens
   * this one: a drag or arrow key uses the same limit as a fit, and the right
   * column re-fits (shrinks live) on the announce that follows each change.
   * Below lg (or with no layout): no limit but the column's own range.
   */
  const limit = useCallback(() => (canMeasureRails() ? reach() + rightRailYield() : Infinity), [reach]);

  const clamp = useCallback(
    (proposed: number) => Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, proposed, limit())),
    [limit],
  );

  /**
   * T35: shrink the applied width to the space there is, and grow it back up
   * to the chosen width when the space returns. The right column of /my/addon
   * gives way first: its spare width counts as space here (limit), and it
   * re-fits when this one announces its change. T34/T35d: aria-valuemax =
   * what a drag can reach, the same limit: the static 360, or less where
   * main's minimum stops it first once the right column is at its minimum.
   * Nothing runs below lg, while collapsed to the rail, or mid-drag (the drag
   * owns the width); leaving those states re-fits through watchRails.
   */
  const fit = useCallback(() => {
    const handle = handleRef.current;
    if (!handle || !canMeasureRails()) return;
    if ((document.getElementById(SIDEBAR_TOGGLE_ID) as HTMLInputElement | null)?.checked) return;
    if (!dragging.current) {
      const next = fitWidth(SIDEBAR, chosen.current, limit());
      if (next !== width.current) {
        apply(next);
        announceRailChange();
      }
    }
    // The other column may have changed the shared width.
    handle.setAttribute("aria-valuenow", String(width.current));
    handle.setAttribute("aria-valuemax", String(separatorMax(SIDEBAR, width.current, limit())));
  }, [apply, handleRef, limit]);

  useEffect(() => {
    shared.columns++;
    return () => {
      if (--shared.columns > 0) return;
      width.current = SIDEBAR.def;
      chosen.current = SIDEBAR.def;
    };
  }, []);

  useEffect(() => {
    const handle = handleRef.current;
    const saved = readSidebarWidth();
    if (saved !== undefined) {
      chosen.current = saved;
      const before = width.current;
      apply(clamp(saved));
      // T35d: the other rail fits against this width: tell it.
      if (width.current !== before) announceRailChange();
    }
    if (!handle) return;

    const onPointerDown = (event: PointerEvent) =>
      startRailDrag(event, {
        handle,
        dragging,
        endDrag,
        width: () => width.current,
        onMove: (startWidth, dx) => {
          const before = width.current;
          apply(clamp(startWidth + dx));
          // T35d: the right column shrinks (or grows back) live, every step;
          // its re-fit announces too, and this hook's fit then leaves the
          // dragged width alone (dragging), so the events settle.
          if (width.current !== before) announceRailChange();
        },
        onCommit: () => {
          chosen.current = width.current;
          saveSidebarWidth(width.current);
          announceRailChange();
        },
      });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const next = clamp(width.current + (event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP));
        // At a limit nothing changes, so the chosen width stays (as for a press without a move).
        if (next === width.current) return;
        chosen.current = next;
        apply(next);
        saveSidebarWidth(next);
        announceRailChange();
      } else if (event.key === "Home") {
        event.preventDefault();
        chosen.current = SIDEBAR.def;
        apply(SIDEBAR.def);
        saveSidebarWidth(SIDEBAR.def);
        announceRailChange();
      }
    };
    handle.addEventListener("pointerdown", onPointerDown);
    handle.addEventListener("keydown", onKeyDown);
    return () => {
      // T35b: unmounted mid-drag: no window listeners left behind.
      endDrag.current?.(false);
      handle.removeEventListener("pointerdown", onPointerDown);
      handle.removeEventListener("keydown", onKeyDown);
    };
  }, [apply, clamp, handleRef]);

  // After the saved width is applied above.
  useEffect(() => watchRails(fit), [fit]);
}
