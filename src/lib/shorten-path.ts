/**
 * Shorten a filesystem path from the START, keeping the tail (deepest
 * segments) visible with a leading ellipsis.
 *
 *   shortenPath("/Volumes/GoldenSnake/git/use-code-cli", 20)
 *   // → "…/git/use-code-cli"
 *
 * The elision is segment-aware: it never cuts a folder name in half. When the
 * last segment alone does not fit, that segment is itself clipped (still from
 * the start) so the result never exceeds `maxLength`.
 *
 * The full value is expected to be exposed separately (e.g. a title attribute),
 * so this only ever returns the display string.
 */
const PATH_ELLIPSIS = "…";

export function shortenPath(path: string, maxLength: number): string {
  const full = String(path ?? "");
  if (!full || !Number.isFinite(maxLength) || maxLength <= 0) return full;
  const max = Math.floor(maxLength);
  if (full.length <= max) return full;
  // No room for even the ellipsis plus one character.
  if (max <= PATH_ELLIPSIS.length) return PATH_ELLIPSIS.slice(0, max);

  const segments = full.split("/").filter((segment) => segment.length > 0);
  // Keep as many trailing segments as fit after the leading ellipsis.
  let tail = "";
  for (let i = segments.length - 1; i >= 0; i--) {
    const candidate = "/" + segments[i] + tail;
    if (PATH_ELLIPSIS.length + candidate.length > max) break;
    tail = candidate;
  }
  if (tail) return PATH_ELLIPSIS + tail;

  // Not even the last segment fits: clip it, keeping its end. The guard above
  // (max > ellipsis length) keeps the kept length at least 1.
  const last = segments[segments.length - 1] ?? full;
  const keep = Math.max(1, max - PATH_ELLIPSIS.length);
  return PATH_ELLIPSIS + last.slice(-keep);
}
