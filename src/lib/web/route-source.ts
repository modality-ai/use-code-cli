import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { getLocalProjectUrl, readPersistedState } from "../tunnel";
import { discoverFiles, matchRoute, PAGE_FILE } from "./web-routes";

/**
 * The selector picker's Source line: the source folder that renders
 * a picked page, when that page is served by this app. Server-only.
 *
 * The answer comes from the server's own route table (web-routes'
 * discoverFiles over the web dir), never from munging the URL: a dynamic
 * segment resolves to its bracket folder because that is the folder the
 * server registered. Anything else (another site, an unknown route, no URL)
 * yields null, and the picker shows no Source line.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const effectivePort = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

/** The origins and loopback ports that reach this server. */
export interface SelfOrigins {
  origins: string[];
  loopbackPorts: string[];
}

function parse(url: string | null | undefined): URL | null {
  if (!url) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * What counts as this app for a request: the origin the request itself came
 * in on (the picker runs in this app's UI, on localhost or through the
 * tunnel), this server's loopback port, and the tunnel URL recorded for that
 * port. A tunnel recorded for another server on another port does not count.
 */
export function selfOriginsFor(
  request: Request,
  deps: { localUrl?: () => string; tunnelState?: () => { url: string | null; port?: string; owner?: { port?: string } } | null } = {},
): SelfOrigins {
  const origins: string[] = [];
  const ports = new Set<string>();
  const req = parse(request.url);
  if (req) {
    origins.push(req.origin);
    if (LOOPBACK.has(req.hostname)) ports.add(effectivePort(req));
  }
  try {
    const local = parse((deps.localUrl ?? getLocalProjectUrl)());
    if (local) ports.add(effectivePort(local));
  } catch {
    // No server registered in this module instance: the request origin still counts.
  }
  let state: ReturnType<NonNullable<typeof deps.tunnelState>> = null;
  try {
    state = (deps.tunnelState ?? readPersistedState)();
  } catch {
    state = null;
  }
  const tunnel = parse(state?.url);
  const statePort = state?.owner?.port ?? state?.port;
  if (tunnel && statePort) {
    // Reached through the tunnel: the tunnel's port is ours.
    if (req && tunnel.origin === req.origin) ports.add(statePort);
    if (ports.has(statePort) && !origins.includes(tunnel.origin)) origins.push(tunnel.origin);
  }
  return { origins, loopbackPorts: [...ports] };
}

/** True when `url` is served by this app: one of its origins, or loopback on its port. */
export function isSelfOrigin(url: URL, self: SelfOrigins): boolean {
  if (self.origins.includes(url.origin)) return true;
  return LOOPBACK.has(url.hostname) && self.loopbackPorts.includes(effectivePort(url));
}

/**
 * A built server serves dist/web; the code to open is the matching folder in
 * src/web when it exists. Otherwise the folder as served.
 */
function sourceDir(dir: string): string {
  const m = /^(.*)\/dist\/web(\/.*)?$/.exec(dir);
  if (m) {
    const src = `${m[1]}/src/web${m[2] ?? ""}`;
    if (existsSync(src)) return src;
  }
  return dir;
}

const tableCache = new Map<string, Map<string, string>>();

/** The page route table for `webDir`, read once per process (the same discovery the server runs). */
export function pageRouteTable(webDir: string): Map<string, string> {
  let table = tableCache.get(webDir);
  if (!table) {
    table = discoverFiles(webDir, "", PAGE_FILE);
    tableCache.set(webDir, table);
  }
  return table;
}

/**
 * The absolute source folder (trailing slash) that renders `pageUrl`, or null
 * when the URL is missing, not this app's, or matches no page route.
 */
export function sourceFolderFor(pageUrl: string | null | undefined, opts: { self: SelfOrigins; routes: Map<string, string> }): string | null {
  const url = parse(pageUrl);
  if (!url || !isSelfOrigin(url, opts.self)) return null;
  const route = matchRoute(url.pathname, opts.routes.keys());
  if (!route) return null;
  const file = opts.routes.get(route);
  if (!file) return null;
  return `${sourceDir(dirname(file))}/`;
}
