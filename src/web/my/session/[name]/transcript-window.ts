/**
 * Windowed transcript rendering: only the newest entries are mounted at first,
 * older ones mount in batches on demand. Pure helpers (leaf module, no React)
 * so SessionView and tests share one definition.
 */

/** Newest entries mounted at first. Must stay >= SSR_TAIL_ENTRIES (50), so the
 *  server-rendered tail and the first client render are the same rows. */
export const RENDER_WINDOW = 100;

/** Older entries mounted per "show earlier" step (sentinel or button). */
export const RENDER_BATCH = 100;

/** Stable React key / window anchor for an entry: transcript id, else its
 *  absolute index in the full list (entries without ids never reorder). */
export function entryKey(e: { id?: number | null } | null | undefined, absoluteIndex: number): string {
  return e?.id !== undefined && e?.id !== null ? `id-${e.id}` : `i-${absoluteIndex}`;
}

/**
 * Index of the oldest mounted entry.
 *
 * - Default: the newest `window` entries.
 * - `pinnedKey` (the oldest entry mounted in the previous commit) keeps every
 *   row the user already has: appends grow the window instead of sliding it,
 *   and "show earlier" moves the pin back. The pin never shrinks the window
 *   below the default (a snapshot replacing the SSR tail still mounts the
 *   newest `window`).
 * - A pin that no longer exists (resync dropped it) falls back to the default.
 */
export function windowStart(
  entries: ReadonlyArray<{ id?: number | null } | null | undefined>,
  pinnedKey: string | null,
  window = RENDER_WINDOW,
): number {
  const fallback = Math.max(0, entries.length - window);
  if (pinnedKey === null) return fallback;
  for (let i = 0; i < entries.length; i++) {
    if (entryKey(entries[i], i) === pinnedKey) return Math.min(i, fallback);
  }
  return fallback;
}
