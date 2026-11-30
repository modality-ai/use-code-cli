import { serveStatic } from "@hono/bun";
import type { MiddlewareHandler } from "hono";
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const root = join(import.meta.dir, "..", "..");
export const publicRoot = join(root, "public");

export const cacheFor = (path: string, isDev = process.env.NODE_ENV !== "production"): string => {
  if (path.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (path.startsWith("/static/scene/")) return "public, max-age=0, must-revalidate";
  if ((path.startsWith("/dist/") && path.endsWith(".js")) || (path.startsWith("/dist/") && path.endsWith(".css")))
    return isDev ? "no-cache" : "public, max-age=0, must-revalidate";
  if (path.endsWith(".html") || path === "/" || !path.includes(".")) return "no-cache";
  return "public, max-age=300, must-revalidate";
};

export function shouldReturn304(
  isDev: boolean,
  ifNoneMatch: string | undefined,
  etag: string | null | undefined,
): boolean {
  return !isDev && Boolean(etag) && ifNoneMatch === etag;
}

/** Only gzip is served by this app; Brotli variants are never selected. */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let explicitGzip = false;
  let wildcard = false;
  for (const part of header.split(",")) {
    const [token, ...params] = part.trim().split(";");
    const name = token?.trim().toLowerCase();
    if (name !== "gzip" && name !== "*") continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      // An explicit gzip;q=0 rejects gzip even when a wildcard follows.
      if (name === "gzip") return false;
      continue;
    }
    if (name === "gzip") explicitGzip = true;
    else wildcard = true;
  }
  return explicitGzip || wildcard;
}

/** Resolve a request path to its gzip sibling, never escaping publicRoot. */
export function gzipVariantFor(path: string): string | undefined {
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { return undefined; }
  const file = resolve(publicRoot, `.${decoded}`);
  if (file !== publicRoot && !file.startsWith(publicRoot + sep)) return undefined;
  const gz = file + ".gz";
  return existsSync(gz) ? gz : undefined;
}

const files: MiddlewareHandler = serveStatic({
  root: publicRoot,
  // Hono's precompressed mode prefers Brotli; gzip is selected explicitly below.
  precompressed: false,
  onFound: (file, c) => {
    const stat = statSync(file);
    const encoding = c.res.headers.get("content-encoding");
    const isDev = process.env.NODE_ENV !== "production";
    c.header("cache-control", cacheFor(c.req.path, isDev));
    c.header("etag", `"${stat.size}-${Math.floor(stat.mtimeMs)}${encoding ? `-${encoding}` : ""}"`);
    c.header("vary", "accept-encoding");
  },
});

/** Pure classifier: should the static file server be skipped for this path?
 *  Extensionless paths and session routes are handled by the dynamic router. */
export const shouldSkipStatic = (path: string): boolean =>
  !path.includes(".") || path.startsWith("/my/session/") || path.startsWith("/my/sessions") || path.startsWith("/my/projects") || path.startsWith("/my/project/") || path.startsWith("/my/tunnel") || path.startsWith("/session/") || path.startsWith("/sessions");

export const staticHandler: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    await next();
    return;
  }
  // Page routes and extensionless paths are handled by the dynamic router;
  // don't let serveStatic try (and fail with a status-0 response) on them.
  const path = c.req.path;
  if (shouldSkipStatic(path)) {
    await next();
    return;
  }
  const response = await files(c, next);
  if (!response || !response.status) return;
  c.res = response;

  // Swap in the gzip sibling only for clients that accept gzip. serveStatic
  // stays uncompressed, so streams and dynamic responses are never touched.
  const gz = acceptsGzip(c.req.header("accept-encoding")) ? gzipVariantFor(path) : undefined;
  if (gz) {
    const etag = c.res.headers.get("etag");
    const gzipEtag = etag && !/-gzip"$/.test(etag) ? etag.replace(/"$/, "-gzip\"") : etag;
    const headers = new Headers(c.res.headers);
    headers.delete("content-length");
    c.res = new Response(c.req.method === "HEAD" ? null : Bun.file(gz), {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
    // Hono's c.res setter re-applies headers from the original Response, so
    // set the encoding-aware values after assignment.
    if (gzipEtag) c.res.headers.set("etag", gzipEtag);
    c.res.headers.set("content-encoding", "gzip");
    c.res.headers.set("vary", "accept-encoding");
  }

  const isDev = process.env.NODE_ENV !== "production";
  const etag = c.res.headers.get("etag");
  if (shouldReturn304(isDev, c.req.header("if-none-match"), etag)) c.res = new Response(null, { status: 304 });
};
