import { afterEach, beforeEach, expect } from "bun:test";
import { act, waitFor } from "reshow-unit";

/**
 * Shared test isolation for the DOM globals browser tests mutate.
 *
 * Every browser test file used to hand-roll its own reset
 * (`globalThis.fetch = originalFetch; win.matchMedia = originalMatchMedia;`
 * plus a `happyDOM.setURL`), and one forgotten line leaks into the NEXT file -
 * which is how "clicking a chip" started failing only when run next to the
 * schedule tests: window.location was left at a session path.
 *
 * Usage, once per file (or per describe to scope it):
 *
 *   const dom = isolateDom({ url: "http://localhost/my/schedule" });
 *   // That's it: setup runs in beforeEach, restore in afterEach, and a leak
 *   // detector throws at the end of a case that left a guarded global changed.
 *   // A case may override through the handle: dom.setFetch(mock), dom.setURL(..)
 *
 * Lifecycle rule: the utility owns fetch/matchMedia/location. Do not also reset
 * them in the file's own afterEach - hooks run in registration order, so the
 * leak check would see your cleanup as a leak. Keep other cleanup (e.g.
 * testing-library's cleanup()) anywhere; it does not touch these globals.
 */

/** Globals the utility snapshots and restores. */
export type GuardedGlobal = "location" | "matchMedia" | "fetch";

export interface IsolateDomOptions {
  /** URL each case starts from (default: leave the URL as it was). */
  url?: string;
  /** Throw when a case leaves a guarded global changed (default true). */
  detectLeaks?: boolean;
  /**
   * Which globals the leak check watches (default all). A file whose whole
   * subject is the URL - the schedule tests assert the query string - passes
   * ["fetch", "matchMedia"] instead of marking every case allowLeak.
   */
  guard?: GuardedGlobal[];
}

export interface IsolateDomHandle {
  /** Put every guarded global back to its per-case snapshot (also in afterEach). */
  restore: () => void;
  /** Point the test window at a URL (no-op when there is no happy-dom). */
  setURL: (url: string) => void;
  /** Replace fetch for this case (restored afterwards). */
  setFetch: (impl: typeof fetch) => void;
  /** Replace matchMedia for this case (restored afterwards). */
  setMatchMedia: (impl: ((query: string) => MediaQueryList) | undefined) => void;
  /** Let the leak check ignore a global this case changes on purpose. */
  allowLeak: (name: GuardedGlobal) => void;
  /** Current window.location.href, or null without a window. */
  href: () => string | null;
}

type Win = {
  location?: { href?: string };
  matchMedia?: ((query: string) => MediaQueryList) | undefined;
  happyDOM?: { setURL?: (url: string) => void };
};

const win = (): Win | undefined => (globalThis as { window?: Win }).window;

const hrefOf = (): string | null => win()?.location?.href ?? null;

const setURL = (url: string): void => {
  win()?.happyDOM?.setURL?.(url);
};

const show = (v: unknown): string => (typeof v === "function" ? "[function]" : JSON.stringify(v ?? null));

/**
 * Snapshot the guarded globals, register per-case setup/restore, and return a
 * handle for in-case overrides.
 */
export function isolateDom(options: IsolateDomOptions = {}): IsolateDomHandle {
  const { detectLeaks = true, url, guard = ["fetch", "matchMedia", "location"] } = options;
  // origin*: what restore() puts back. expected*: what the leak check compares
  // against - the file's own beforeEach may deliberately install mocks through
  // the handle, and that is not a leak; a case assigning the global directly is.
  let originFetch: typeof fetch | undefined;
  let originMatchMedia: Win["matchMedia"];
  let originHref: string | null = null;
  let expectedFetch: typeof fetch | undefined;
  let expectedMatchMedia: Win["matchMedia"];
  let expectedHref: string | null = null;
  let allowed = new Set<GuardedGlobal>();

  const restore = (): void => {
    if (originFetch !== undefined) globalThis.fetch = originFetch;
    const w = win();
    if (!w) return;
    w.matchMedia = originMatchMedia;
    // location is a read-only accessor in happy-dom, so it goes back through
    // the API it exposes.
    if (originHref !== null && w.location?.href !== originHref) setURL(originHref);
  };

  beforeEach(() => {
    allowed = new Set();
    originFetch = globalThis.fetch;
    originMatchMedia = win()?.matchMedia;
    // Snapshot after applying the configured URL: restore puts a case back to
    // where it started, not to the window's default.
    if (url !== undefined) setURL(url);
    originHref = hrefOf();
    expectedFetch = globalThis.fetch;
    expectedMatchMedia = win()?.matchMedia;
    expectedHref = hrefOf();
  });

  afterEach(() => {
    const leaks: string[] = [];
    if (detectLeaks) {
      if (guard.includes("fetch") && !allowed.has("fetch") && globalThis.fetch !== expectedFetch) {
        leaks.push(`fetch: replaced by the case and not restored (now ${show(globalThis.fetch)})`);
      }
      const w = win();
      if (w) {
        if (guard.includes("matchMedia") && !allowed.has("matchMedia") && w.matchMedia !== expectedMatchMedia) {
          leaks.push(`matchMedia: replaced by the case and not restored (now ${show(w.matchMedia)})`);
        }
        if (guard.includes("location") && !allowed.has("location") && w.location?.href !== expectedHref) {
          leaks.push(`location: expected ${show(expectedHref)}, left ${show(w.location?.href)}`);
        }
      }
    }
    restore();
    if (leaks.length) {
      throw new Error(
        `isolateDom: leaked global(s) at the end of the case:\n  - ${leaks.join("\n  - ")}\n` +
          `Restore them, or call dom.allowLeak(...) when the change is deliberate.`,
      );
    }
  });

  return {
    restore,
    setURL: (next) => {
      setURL(next);
      expectedHref = hrefOf();
    },
    setFetch: (impl) => {
      globalThis.fetch = impl;
      expectedFetch = impl;
    },
    setMatchMedia: (impl) => {
      const w = win();
      if (w) w.matchMedia = impl as never;
      expectedMatchMedia = impl as never;
    },
    allowLeak: (name) => {
      allowed.add(name);
    },
    href: hrefOf,
  };
}

/**
 * Click (or dispatch) and wait for the observable outcome - no fixed sleeps.
 *
 * An explicit ms on reshow-unit's act is only a MINIMUM wait, so
 * `await act(() => el.click(), 10)` is a race under load. This drives the event
 * inside act, then polls the assertion with waitFor:
 *
 *   await clickAndWait(chip, () => expect(chip.getAttribute("aria-current")).toBe("page"));
 */
export async function clickAndWait(
  el: Element | null | undefined,
  outcome: () => void | Promise<void>,
  init?: EventInit,
): Promise<void> {
  expect(el, "clickAndWait: the element under test should exist").not.toBeNull();
  await act(() => {
    if (init) {
      const Ctor = (globalThis as any).window?.MouseEvent;
      el!.dispatchEvent(Ctor ? new Ctor("click", { bubbles: true, cancelable: true, ...init }) : new Event("click", { bubbles: true, cancelable: true, ...init }));
    } else (el as HTMLElement).click();
  });
  await waitFor(outcome);
}
