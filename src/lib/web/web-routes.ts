import { readdirSync, statSync } from "node:fs";

/**
 * The app's file-system route table, shared by the server (which registers
 * these routes) and anything that needs to ask "which folder serves this
 * path?" (the selector picker's Source line). One discovery function, so the
 * answer cannot drift from what the server actually serves.
 */

/** A route dir name as a route segment: `[name]` -> `:name`, anything else as-is. */
export function routeSegment(name: string): string {
  return /^\[(.*)\]$/.test(name) ? `:${name.slice(1, -1)}` : name;
}

/** Route -> file for every file under `dir` whose name matches `pattern` (e.g. page.tsx). */
export function discoverFiles(dir: string, base = "", pattern: RegExp): Map<string, string> {
  const routes = new Map<string, string>();
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return routes;
  }
  for (const name of entries) {
    const full = `${dir}/${name}`;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const segment = routeSegment(name);
      const sub = discoverFiles(full, base ? `${base}/${segment}` : segment, pattern);
      for (const [r, f] of sub) routes.set(r, f);
      continue;
    }
    if (pattern.test(name)) {
      const route = base === "" ? "/" : `/${base}`;
      routes.set(route, full);
    }
  }
  return routes;
}

export const PAGE_FILE = /^page\.(tsx|ts|jsx|js)$/;

/**
 * The route that serves `pathname`, or null. A `:param` segment matches one
 * non-empty path segment (an encoded `%2F` stays inside its segment, as in the
 * server's router). When several routes match, the one with the most static
 * segments wins, so `/my/projects` beats a `/my/:x` sibling.
 */
export function matchRoute(pathname: string, routes: Iterable<string>): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const segs = path.split("/");
  let best: { route: string; score: number } | null = null;
  for (const route of routes) {
    const rsegs = route.split("/");
    if (rsegs.length !== segs.length) continue;
    let score = 0;
    let ok = true;
    for (let i = 0; i < rsegs.length; i++) {
      const r = rsegs[i]!;
      const s = segs[i]!;
      if (r.startsWith(":")) {
        if (!s) { ok = false; break; }
      } else if (r === s) {
        score++;
      } else {
        ok = false;
        break;
      }
    }
    if (ok && (!best || score > best.score)) best = { route, score };
  }
  return best?.route ?? null;
}
