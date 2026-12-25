/**
 * Middle-truncate a name so its distinguishing suffix survives (default
 * session names are `<project>-<suffix>`): "use-code-cli-session-abc" ->
 * "use-code…ion-abc". Names up to `max` characters are returned unchanged.
 * Shared by the session switcher and the breadcrumb.
 */
export function middleTruncate(name: string, max = 18): string {
  const s = String(name ?? "");
  if (s.length <= max || max < 4) return s;
  const keep = max - 3;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return s.slice(0, head) + "…" + s.slice(s.length - tail);
}
