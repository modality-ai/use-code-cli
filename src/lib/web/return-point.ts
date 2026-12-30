import { useEffect, useRef, useState } from "react";

/**
 * The way back: a per-tab return record in sessionStorage.
 *
 * When the app shell sends an in-app navigation it records, for the target,
 * where it came from (path + that page's label), and saves a snapshot of the
 * page being left (scroll + page-defined UI state). A back move (browser
 * Back/Forward, a crumb, the Back chip) marks the next mount of its target as
 * a return, and that page then takes its snapshot to restore itself. Any
 * other link or navigateTo move never marks, so it starts fresh.
 *
 * Plain leaf module: no React DOM, no `.client` imports. Every storage access
 * is guarded: missing or full storage (private mode, quota) means no way-back
 * info, never an exception.
 */

export const RETURN_TTL_MS = 30 * 60_000;
export const RETURN_MAX = 20;
/** A return mark is for the very next mount: it expires quickly if unused. */
export const MARK_TTL_MS = 60_000;
const KEY = "ucc:return:v1";

export interface ReturnRecord {
  /** Path + search of the page you came from. */
  from: string;
  /** That page's own label (its current crumb), e.g. "po-use-code-cli". */
  label: string;
  at: number;
}

export interface Snapshot {
  scrollY: number;
  /** Page-defined: { filter, tab, openedKey, switcher: { query, selectedKey } }. */
  ui?: Record<string, unknown>;
  at: number;
}

interface ReturnState {
  records: Record<string, ReturnRecord>;
  snapshots: Record<string, Snapshot>;
  /** The one pending return: the next mount of `path` restores. */
  mark?: { path: string; at: number } | null;
}

const empty = (): ReturnState => ({ records: {}, snapshots: {}, mark: null });

/** Entries younger than the TTL, then the newest RETURN_MAX of them. */
export function prune<T extends { at: number }>(map: Record<string, T>, now: number): Record<string, T> {
  const fresh = Object.entries(map).filter(
    ([, v]) => v && typeof v.at === "number" && now - v.at <= RETURN_TTL_MS,
  );
  fresh.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(fresh.slice(0, RETURN_MAX));
}

/** One entry of a map when it is still within the TTL, else null. */
export function pick<T extends { at: number }>(map: Record<string, T>, key: string, now: number): T | null {
  const v = map?.[key];
  return v && typeof v.at === "number" && now - v.at <= RETURN_TTL_MS ? v : null;
}

function storage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage === "undefined" ? null : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

function load(): ReturnState {
  try {
    const raw = storage()?.getItem(KEY);
    if (!raw) return empty();
    const parsed = JSON.parse(raw) as Partial<ReturnState>;
    return {
      records: parsed.records && typeof parsed.records === "object" ? parsed.records : {},
      snapshots: parsed.snapshots && typeof parsed.snapshots === "object" ? parsed.snapshots : {},
      mark: parsed.mark ?? null,
    };
  } catch {
    return empty();
  }
}

function save(state: ReturnState, now: number): void {
  try {
    const out: ReturnState = {
      records: prune(state.records, now),
      snapshots: prune(state.snapshots, now),
      mark: state.mark && now - state.mark.at <= MARK_TTL_MS ? state.mark : null,
    };
    storage()?.setItem(KEY, JSON.stringify(out));
  } catch {
    // Full or unavailable storage: the way back is a convenience, never an error.
  }
}

/** The window's location (a test DOM may expose it only on `window`). */
function locationOf(): Location | undefined {
  return (globalThis.window?.location ?? globalThis.location) as Location | undefined;
}

/** Pages registered by useReturnPoint: their label and UI snapshot getter. */
const points = new Map<string, { label: string; getUi?: () => Snapshot["ui"] }>();

/**
 * A full page load that was a reload has no way back. Only the page the
 * tab loaded on counts, and only until the first in-app navigation.
 */
let reloadedPath: string | null | undefined;
function reloadedAt(): string | null {
  if (reloadedPath !== undefined) return reloadedPath;
  reloadedPath = null;
  try {
    const nav = globalThis.performance?.getEntriesByType?.("navigation")?.[0] as
      | { type?: string }
      | undefined;
    const loc = locationOf();
    if (nav?.type === "reload" && loc) reloadedPath = loc.pathname + loc.search;
  } catch {
    // No performance API: treat as a normal load.
  }
  return reloadedPath;
}

function labelOf(path: string): string {
  const registered = points.get(path)?.label;
  if (registered) return registered;
  try {
    return String(globalThis.document?.title || path);
  } catch {
    return path;
  }
}

function scrollY(): number {
  try {
    return Math.max(0, Math.round(Number(globalThis.window?.scrollY) || 0));
  } catch {
    return 0;
  }
}

/** App shell, on every in-app navigation that is actually sent. */
export function recordNavigation(fromPath: string, toPath: string, now: number = Date.now()): void {
  if (!fromPath || !toPath || fromPath === toPath) return;
  // Once the tab has moved in-app, the reload no longer describes any page.
  reloadedPath = null;
  const state = load();
  state.records[toPath] = { from: fromPath, label: labelOf(fromPath), at: now };
  let ui: Snapshot["ui"];
  try {
    ui = points.get(fromPath)?.getUi?.();
  } catch {
    ui = undefined;
  }
  state.snapshots[fromPath] = { scrollY: scrollY(), ...(ui ? { ui } : {}), at: now };
  // A pending return for another page is stale: this navigation goes
  // elsewhere. One for the target stays (a crumb marks, then navigates).
  if (state.mark && state.mark.path !== toPath) state.mark = null;
  save(state, now);
}

/** Where this page was entered from (null: direct, expired, reload, or from == self). */
export function originOf(path: string, now: number = Date.now()): ReturnRecord | null {
  if (!path || reloadedAt() === path) return null;
  const rec = pick(load().records, path, now);
  // `from` becomes a link href: only an in-app path, never a scheme or `//host`.
  const local = typeof rec?.from === "string" && rec.from.startsWith("/") && !rec.from.startsWith("//");
  return rec && local && rec.from !== path ? rec : null;
}

/** The shell marks the next mount of `path` as a return (Back/Forward, crumb, chip). */
export function markReturn(path: string, now: number = Date.now()): void {
  if (!path) return;
  const state = load();
  state.mark = { path, at: now };
  save(state, now);
}

/** For the mounting page: its snapshot if this mount is a return, else null. Consumes the mark. */
export function takeRestore(path: string, now: number = Date.now()): Snapshot | null {
  if (!path) return null;
  const state = load();
  const mark = state.mark;
  if (!mark || mark.path !== path || now - mark.at > MARK_TTL_MS) return null;
  state.mark = null;
  save(state, now);
  return pick(state.snapshots, path, now);
}

/**
 * The snapshot a pending return will hand `path`, without consuming the mark:
 * the shell uses it to put the scroll back early (instead of jumping to the
 * top) before the page itself takes the restore on mount.
 */
export function peekRestore(path: string, now: number = Date.now()): Snapshot | null {
  if (!path) return null;
  const state = load();
  const mark = state.mark;
  if (!mark || mark.path !== path || now - mark.at > MARK_TTL_MS) return null;
  return pick(state.snapshots, path, now);
}

/**
 * This page's key as the app shell records it (path + search), for
 * `returnFor` and `useReturnPoint`. The server has no location: it gets
 * `fallback`, which only has to be truthy (neither hook renders the string).
 */
export function herePath(fallback: string): string {
  try {
    const loc = locationOf();
    // A real page path only (about:blank and friends have none).
    if (loc && typeof loc.pathname === "string" && loc.pathname.startsWith("/")) return loc.pathname + (loc.search || "");
  } catch {
    // No location (server render): fall through.
  }
  return fallback;
}

/**
 * herePath, read once per mount. The shell pushes the next URL before its
 * fetch, so a re-render of the page being left would otherwise key itself as
 * the page it is leaving for. The shell remounts the page on every swap.
 */
export function useHerePath(fallback: string): string {
  return useState(() => herePath(fallback))[0];
}

/** Page registers its label + snapshot getter; read by recordNavigation at leave time. */
export function useReturnPoint(path: string, label: string, getUi?: () => Snapshot["ui"]): void {
  // The getter is read at leave time through a ref, so a page can pass a fresh
  // closure every render without re-registering.
  const getUiRef = useRef(getUi);
  getUiRef.current = getUi;
  useEffect(() => {
    if (!path) return;
    const entry = { label, getUi: () => getUiRef.current?.() };
    points.set(path, entry);
    return () => {
      if (points.get(path) === entry) points.delete(path);
    };
  }, [path, label]);
}

/** Tests only: forget registrations and the reload detection. */
export function resetReturnPointForTests(): void {
  points.clear();
  reloadedPath = undefined;
}
