/**
 * How tall the web terminal may be: the rest of the visible page below its
 * top edge. Pure, so the iPhone cases are unit tested:
 *  - the visible height is the visual viewport's (it shrinks while the
 *    on-screen keyboard is open; the layout viewport and 100vh do not);
 *  - pinch-zoom also shrinks the visual viewport, and must not shrink the
 *    terminal (or resize the PTY), so a zoomed viewport falls back to the
 *    layout height;
 *  - the home-indicator inset is kept clear, except while the keyboard covers
 *    it anyway.
 */

export interface ViewportLike {
  height: number;
  scale?: number;
}

/** Below this the terminal stops shrinking; the page may scroll instead. */
export const MIN_TERMINAL_HEIGHT = 120;
/** A visual viewport this much shorter than the layout one means the keyboard is up. */
const KEYBOARD_MIN_PX = 120;

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** The usable height of the page right now, in CSS px. */
export function visibleHeight(innerHeight: number, vv?: ViewportLike | null): number {
  if (!vv || !finite(vv.height) || vv.height <= 0) return innerHeight;
  const zoomed = finite(vv.scale) && Math.abs(vv.scale - 1) > 0.01;
  return zoomed ? innerHeight : vv.height;
}

/** Whether an on-screen keyboard is taking part of the layout viewport. */
export function keyboardOpen(innerHeight: number, vv?: ViewportLike | null): boolean {
  return innerHeight - visibleHeight(innerHeight, vv) >= KEYBOARD_MIN_PX;
}

/**
 * The terminal box height: from its top (document px, as laid out with the
 * page unscrolled) down to the bottom of what is visible, minus the bottom
 * safe-area inset when the keyboard is closed.
 */
export function terminalHeight(input: {
  innerHeight: number;
  vv?: ViewportLike | null;
  /** The box's top edge in document px. */
  top: number;
  /** env(safe-area-inset-bottom), px. */
  insetBottom?: number;
  min?: number;
}): number {
  const { innerHeight, vv, top } = input;
  const inset = keyboardOpen(innerHeight, vv) ? 0 : Math.max(0, input.insetBottom ?? 0);
  const h = Math.floor(visibleHeight(innerHeight, vv) - Math.max(0, top) - inset);
  return Math.max(input.min ?? MIN_TERMINAL_HEIGHT, h);
}

/**
 * Run `fn` once per animation frame however many events asked for it: a
 * visualViewport resize, its scroll and a window resize often arrive together.
 */
export function createFrameScheduler(
  fn: () => void,
  raf: (cb: () => void) => number,
  caf: (id: number) => void,
) {
  let id: number | null = null;
  return {
    schedule() {
      if (id !== null) return;
      id = raf(() => {
        id = null;
        fn();
      });
    },
    dispose() {
      if (id !== null) caf(id);
      id = null;
    },
  };
}

/**
 * Trailing debounce for the PTY resize POST: the box re-fits every frame while
 * a window is dragged or the keyboard animates, but the real PTY is resized
 * once, with the size it settled on.
 */
export function createTrailingDebounce<A extends unknown[]>(
  fn: (...args: A) => void,
  ms: number,
  set: (cb: () => void, ms: number) => unknown,
  clear: (id: unknown) => void,
) {
  let timer: unknown = null;
  let last: A | null = null;
  return {
    call(...args: A) {
      last = args;
      if (timer !== null) clear(timer);
      timer = set(() => {
        timer = null;
        const a = last!;
        last = null;
        fn(...a);
      }, ms);
    },
    dispose() {
      if (timer !== null) clear(timer);
      timer = null;
      last = null;
    },
  };
}

/** How long the size must hold before the PTY is told. */
export const RESIZE_SETTLE_MS = 120;
