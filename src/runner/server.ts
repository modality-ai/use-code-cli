import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { staticHandler } from "./static";
import { APP_NAME, REDIRECTS } from "../config/constants";
import { isCsrfSafe, requireAuth } from "../lib/web/auth";
import { htmlResponse, jsonResponse } from "../lib/web/gzip";
import { disableTunnel, initTunnel } from "../lib/tunnel";
import { ensureDevCert } from "../lib/dev-cert";
import { startScheduler } from "./scheduler";
import { registerServerAutoLazy } from "./server-auto-lazy";
import React from "react";
import RootLayout, { renderDocument } from "../web/layout";
import AppShell from "../lib/web/app-shell";
import { readServerTreeManifest, renderServerTreeProps, resolveWebModule, serverTreeRoute } from "./server-tree-page";
import { SERVER_TREE_MANIFEST, SERVER_TREE_ROUTES, searchParamsOf } from "../lib/web/server-tree";

export function routeSegment(name: string): string {
  return /^\[(.*)\]$/.test(name) ? `:${name.slice(1, -1)}` : name;
}

// client-manifest.json is keyed by web-relative dir, for both src/ and dist/ paths.
export function relDirFromFilePath(filePath: string): string {
  const rootWeb = /(?:^|\/)(?:src|dist)\/web\//.exec(filePath) ?? /(?:^|\/)web\//.exec(filePath);
  if (!rootWeb) return "";
  const rest = filePath.slice(rootWeb.index + rootWeb[0].length);
  const lastSlash = rest.lastIndexOf("/");
  return lastSlash === -1 ? "" : rest.slice(0, lastSlash);
}

/** Client-side navigation asks for a page as JSON; browsers ask for HTML. */
export function wantsPageJson(accept: string | undefined | null): boolean {
  const value = String(accept || "").toLowerCase();
  return value.includes("application/json") && !value.includes("text/html");
}

/** Path + search of a page request, minus the ajax cache-busting param. */
export function pageLocation(href: string): string {
  const url = new URL(href);
  // Re-serializing rewrites the query's encoding (%20 -> +): only touch the
  // query when there is a param to strip, so the key matches the browser's.
  if (url.searchParams.has("--r")) url.searchParams.delete("--r");
  return url.pathname + url.search;
}

/**
 * Nested layouts (Next.js convention): a `layout.tsx` in a route dir wraps
 * that dir's page and every page below it; outer layouts wrap inner ones.
 * `relDir` is the web-relative route dir ("my/session/[name]"); the returned
 * paths are ordered outermost first ("" is the root dir, src/web/layout.tsx).
 */
export function layoutFilesFor(
  relDir: string,
  layouts: Map<string, string>,
): string[] {
  const segments = relDir === "" ? [] : relDir.split("/");
  const dirs = [""];
  for (let i = 1; i <= segments.length; i++) dirs.push(segments.slice(0, i).join("/"));
  return dirs.map((dir) => layouts.get(dir)).filter((file): file is string => file !== undefined);
}

export function pageTitle(route: string, params: Record<string, string> = {}): string {
  if (route === "/") return APP_NAME;
  return route.slice(1).replace(/:([A-Za-z0-9_]+)/g, (_, key: string) => params[key] ?? `:${key}`);
}

const webDir = new URL("../web", import.meta.url).pathname;

// client-manifest.json maps route dir -> entry script URLs; client-preloads.json
// lists modulepreload chunks so hydration starts before the entry executes.
// Reload on mtime change so client rebuilds take effect without a server restart.
const manifestPath = join(import.meta.dir, "..", "..", "public", "dist", "client-manifest.json");
const preloadsPath = join(import.meta.dir, "..", "..", "public", "dist", "client-preloads.json");
const defaultServerTreeManifestPath = join(import.meta.dir, "..", "..", "public", "dist", SERVER_TREE_MANIFEST);
let cachedManifest: Record<string, string[]> = {};
let cachedPreloads: Record<string, string[]> = {};
let cachedMtime = -1;

async function clientAssetsFor(relDir: string): Promise<{ scripts: string[]; preloads: string[] }> {
  let mtime = -1;
  try {
    mtime = statSync(manifestPath).mtimeMs;
  } catch {}
  if (mtime !== cachedMtime) {
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8"));
      cachedManifest = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      cachedManifest = {};
    }
    try {
      const parsed = JSON.parse(await readFile(preloadsPath, "utf8"));
      cachedPreloads = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      cachedPreloads = {};
    }
    cachedMtime = mtime;
  }
  const scripts = cachedManifest[relDir];
  const preloads = cachedPreloads[relDir];
  return {
    scripts: Array.isArray(scripts) ? scripts : [],
    preloads: Array.isArray(preloads) ? preloads : [],
  };
}

function discoverFiles(dir: string, base = "", pattern: RegExp): Map<string, string> {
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

const pageRoutes = discoverFiles(webDir, "", /^page\.(tsx|ts|jsx|js)$/);
const apiRoutes = discoverFiles(webDir, "", /^route\.(tsx|ts|jsx|js)$/);
// Nested layouts, keyed by web-relative dir ("" is the root document layout).
// Key by the filesystem dir, not discoverFiles' route: routes turn [name] into
// :name, while layoutFilesFor is fed relDirFromFilePath, which keeps [name].
const layoutRoutes = new Map(
  [...discoverFiles(webDir, "", /^layout\.(tsx|ts|jsx|js)$/)].map(([, file]) => [relDirFromFilePath(file), file]),
);

/**
 * Wrap a client route's page in its nested layouts (outermost first), the same
 * composition tools/build-client.ts writes into the route's browser entry, so
 * the tree the server renders inside AppShell is the tree that hydrates.
 */
function withLayouts(Page: React.ComponentType<any>, layouts: React.ComponentType<any>[]): React.ComponentType<any> {
  if (layouts.length === 0) return Page;
  return (props: Record<string, unknown>) =>
    layouts.reduceRight<React.ReactElement>(
      (child, Layout) => React.createElement(Layout, null, child),
      React.createElement(Page, props),
    );
}

export interface StartOptions {
  port?: number;
  host?: string;
  includeOffline?: boolean;
  /** Serve HTTPS + HTTP/3 (QUIC) with the cached self-signed dev cert; beats
   *  the HTTPS env var. Off by default: browsers treat http://localhost as a
   *  secure context, so plain http needs no cert and shows no warnings. */
  https?: boolean;
}

type ServeEnv = Record<string, string | undefined>;

/** buildServeOptions' intent for TLS: start() swaps it for the cached
 *  self-signed dev cert (async, does I/O). */
export const SELF_SIGNED = "self-signed";

export interface ServeOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  port: number;
  hostname: string;
  idleTimeout: number;
  tls?: TlsPem | typeof SELF_SIGNED;
  http3?: true;
  /** Extra loopback listener (the IPv6 half of a dual-stack loopback bind). */
  companion?: { hostname: string; ipv6Only: true };
}

interface TlsPem {
  key: string;
  cert: string;
}

/** ServeOptions ready for Bun.serve: the SELF_SIGNED intent is resolved. */
type ResolvedServeOptions = Omit<ServeOptions, "tls"> & { tls?: TlsPem };

/** SSE streams stay open with no data for long stretches; Bun's default 10s
 *  idle timeout would cut them mid-chunk. 255 is Bun's maximum. */
const IDLE_TIMEOUT_S = 255;

const envFlag = (value: string | undefined): boolean => /^(1|true|yes|on)$/i.test(String(value ?? "").trim());

/**
 * Bun.serve options for start(). Pure: reads only its arguments. Plain http
 * by default; with https it adds the SELF_SIGNED TLS intent plus HTTP/3.
 */
export function buildServeOptions(
  options: StartOptions & { fetch: ServeOptions["fetch"] },
  env: ServeEnv,
): ServeOptions {
  const base: ServeOptions = {
    fetch: options.fetch,
    port: options.port ?? Number(env.PORT ?? 3000),
    hostname: options.host ?? env.HOST ?? "127.0.0.1",
    idleTimeout: IDLE_TIMEOUT_S,
  };
  // Loopback default is dual-stack: `localhost` resolves to ::1 first, so an
  // IPv4-only listener leaves http://localhost dead (or hijacked by whatever
  // else holds [::1]:port). Binding :: instead would open the port to the LAN
  // (and change the tunnel origin), so add a second loopback-only ::1 listener.
  if (base.hostname === "127.0.0.1") base.companion = { hostname: "::1", ipv6Only: true };
  if (!(options.https ?? envFlag(env.HTTPS))) return base;

  // The TCP listener stays on (never `http1: false`): it serves HTTPS/1.1 and
  // advertises h3 via Alt-Svc. TLS applies to it too, so plain http:// to this
  // port stops working, including the cloudflared tunnel origin (see
  // tunnelBlockedByTls). Never set reusePort with http3: oven-sh/bun#49327
  // (reusePort steals live QUIC connections).
  return { ...base, tls: SELF_SIGNED, http3: true };
}

/** The one-line warning when TLS rules out the tunnel, or null when it can run.
 *  getLocalProjectUrl (lib/tunnel.ts) hands cloudflared an http:// origin,
 *  which a TLS listener rejects. */
export function tunnelBlockedByTls(options: Pick<ServeOptions, "tls">): string | null {
  if (!options.tls) return null;
  return "tunnel disabled: origin requires http but the server serves https (start without --https for tunnel mode)";
}

/** Replace the SELF_SIGNED intent with the cached dev cert (generating it once). */
export async function resolveTls(options: ServeOptions): Promise<ResolvedServeOptions> {
  if (options.tls !== SELF_SIGNED) return { ...options, tls: options.tls };
  const devCert = await ensureDevCert();
  if (devCert.generated) console.log(`Generated self-signed dev cert: ${devCert.certPath}`);
  console.log(`Dev cert SPKI sha256: ${devCert.spkiSha256} (Chromium: --ignore-certificate-errors-spki-list=${devCert.spkiSha256})`);
  return { ...options, tls: { key: devCert.key, cert: devCert.cert } };
}

/** Startup lines for the live server; `port` is the bound one (never 0). */
export function listeningLines(options: Pick<ServeOptions, "hostname" | "http3"> & { tls?: unknown }, port: number): string[] {
  const scheme = options.tls ? "https" : "http";
  const lines = [`${APP_NAME} server listening on ${scheme}://${options.hostname}:${port}`];
  if (options.http3) lines.push(`HTTP/3 (QUIC) enabled on udp/${options.hostname}:${port} (experimental)`);
  return lines;
}

interface CreateAppOptions {
  /** Where server-tree.json is read from; tests point it at a temp dist. */
  serverTreeManifestPath?: string;
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const serverTreeManifestPath = options.serverTreeManifestPath ?? defaultServerTreeManifestPath;
  const app = new Hono();
  app.use("*", staticHandler);

  app.use("/my/*", async (c, next) => {
    // CSRF: browsers always send Origin on state-changing requests, so a
    // cross-site attacker cannot pass this check; reject before auth runs.
    const mutating = c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS";
    if (mutating && !isCsrfSafe(c.req.header("Origin"), c.req.url)) {
      const msg = { success: false, error: "cross-origin request rejected" };
      return c.req.path.startsWith("/my/api") ? c.json(msg, 403) : c.text(msg.error, 403);
    }
    const auth = await requireAuth(c.req.raw);
    if (auth.ok) {
      await next();
      return;
    }
    if (c.req.path.startsWith("/my/api")) {
      return c.json({ success: false, error: "unauthorized" }, 401);
    }
    return c.redirect("/login");
  });

  for (const [route, filePath] of apiRoutes) {
    app.all(route, async (c) => {
      const mod: any = await import(filePath);
      const handler = mod[c.req.method];
      if (typeof handler !== "function") {
        return c.json({ success: false, error: "method not allowed" }, 405);
      }
      const res = await handler(c.req.raw);
      return res instanceof Response ? res : c.json(res);
    });
  }

  for (const [route, filePath] of pageRoutes) {
    app.get(route, async (c) => {
      const mod: any = await import(filePath);
      const Page = mod.default;
      const params = c.req.param() as Record<string, string>;
      const title = pageTitle(route, params);
      const relDir = relDirFromFilePath(filePath);
      // Server-tree route (SERVER_TREE_ROUTES): page.tsx is a server
      // component. It runs here, and what it rendered travels as the page's
      // props ({ __tree }); AppShell renders the decoded tree. Only the listed
      // routes consult server-tree.json: a stale build listing a route that
      // went back to "use client" must not run that page as a server component.
      const isServerTree = SERVER_TREE_ROUTES.has(relDir);
      const treeRoute = isServerTree
        ? serverTreeRoute(relDir, readServerTreeManifest(serverTreeManifestPath), (file) =>
            resolveWebModule(webDir, file),
          )
        : undefined;
      if (!treeRoute && isServerTree) {
        throw new Error(
          `server tree: ${relDir} is a server-tree route but ${SERVER_TREE_MANIFEST} does not list it ` +
            `(missing or stale client build; rebuild the client: bun run build:client)`,
        );
      }
      let data: any;
      let PageView: React.ComponentType<any> = Page;
      if (treeRoute) {
        const tree = await treeRoute;
        const searchParams = searchParamsOf(new URL(c.req.url));
        data = await renderServerTreeProps(Page, { params, searchParams }, tree);
        PageView = tree.View;
      } else {
        // A client-entry page's loadData runs here; the browser bundle never
        // has it (tools/strip-server-exports.ts).
        const loadData = typeof mod.loadData === "function" ? mod.loadData : async () => ({});
        data = await loadData({ params, name: params.name, request: c.req.raw });
      }
      const { scripts, preloads } = await clientAssetsFor(relDir);
      const location = pageLocation(c.req.url);
      // Client-side navigation (AppShell): the same props as JSON, no HTML.
      if (wantsPageJson(c.req.header("Accept"))) {
        // Gzipped like /my/api/session: page props can carry transcript entries.
        return jsonResponse(c.req.raw, {
          themePath: scripts.length ? relDir : null,
          entry: scripts[0] ?? null,
          // Server-only pages never serialize loadData to the browser; the
          // shell falls back to a full load for them (themePath null).
          props: scripts.length ? data || {} : null,
          title,
          currentLocation: location,
        }, { headers: { Vary: "Accept", "Cache-Control": "no-store" } });
      }
      let pageEl: React.ReactElement;
      if (scripts.length) {
        // Client route: #root's first content must stay AjaxPage's Suspense
        // marker so the browser hydrates the shell tree the server streamed
        // (see AppShell). Nested layouts therefore go INSIDE AppShell, around
        // the page - the same composition the route's browser entry does
        // (tools/build-client.ts), so both trees match. The root layout is the
        // <html> document shell, applied by renderDocument.
        const layouts: React.ComponentType<any>[] = [];
        for (const layoutFile of layoutFilesFor(relDir, layoutRoutes)) {
          const Layout: any = (await import(layoutFile)).default;
          if (Layout && Layout !== RootLayout) layouts.push(Layout);
        }
        pageEl = React.createElement(AppShell, {
          themePath: relDir,
          Component: withLayouts(PageView, layouts),
          props: data || {},
          location,
        });
      } else {
        // Server-only page: compose every layout from the root dir down to the
        // page's dir, outermost first (layoutFilesFor), page innermost.
        pageEl = React.createElement(PageView, data || {});
        for (const layoutFile of layoutFilesFor(relDir, layoutRoutes).reverse()) {
          const Layout: any = (await import(layoutFile)).default;
          // The root layout is the <html> document shell, applied by renderDocument.
          if (Layout === RootLayout) continue;
          pageEl = React.createElement(Layout, null, pageEl);
        }
      }
      // Only routes with a graph entry need serialized boot props.
      let html = await renderDocument({ title, children: pageEl, bootProps: scripts.length ? data : undefined });
      // HTML and JSON share the URL: keep caches from mixing them up.
      const tags = [
        ...preloads.map((url) => `<link rel="modulepreload" href="${Bun.escapeHTML(url)}">`),
        ...scripts.map((url) => `<script type="module" src="${Bun.escapeHTML(url)}"></script>`),
      ].join("");
      if (tags) html = html.replace("</body>", tags + "</body>");
      return htmlResponse(c.req.raw, html, { headers: { Vary: "Accept" } });
    });
  }

  // Configurable redirects (see src/config/constants.ts REDIRECTS).
  const registeredWildcards = new Set<string>();
  for (const [from, to] of Object.entries(REDIRECTS)) {
    app.get(from, (c) => c.redirect(to));
    // A directory redirect also covers everything beneath it — but only when the
    // source actually has child routes/pages (so we don't turn a simple
    // redirect like /login -> /passkey into a catch-all /login/* -> /passkey).
    const base = from.replace(/\/+$/, "");
    const hasChildPages = [...pageRoutes.keys()].some((r) => r.startsWith(`${base}/`));
    const wildcard = `${base}/*`;
    if (from !== "/" && !from.includes("*") && hasChildPages && !registeredWildcards.has(wildcard)) {
      registeredWildcards.add(wildcard);
      app.get(wildcard, (c) => c.redirect(to));
    }
  }

  app.notFound((c) => c.json({ success: false, error: "not found" }, 404));
  return app;
}

export async function start(options: StartOptions = {}): Promise<ReturnType<typeof Bun.serve>> {
  // SSR must see the same lazy/Suspense tree as the built client bundle, or
  // hydration fails (React #418). No-op when serving the pre-transformed dist/.
  registerServerAutoLazy();
  const app = createApp();
  const serveOptions = await resolveTls(buildServeOptions({ ...options, fetch: app.fetch }, process.env));

  const { companion, ...primaryOptions } = serveOptions;
  const server = Bun.serve(primaryOptions);
  const lines = listeningLines(serveOptions, server.port ?? serveOptions.port);
  if (companion) {
    try {
      Bun.serve({ ...primaryOptions, hostname: companion.hostname, ipv6Only: true } as typeof primaryOptions);
      lines.push(`${APP_NAME} also listening on http://[${companion.hostname}]:${server.port} (localhost resolves to ::1)`);
    } catch {
      // Something else holds [::1]:port; the IPv4 listener still serves.
      lines.push(`warning: could not listen on [${companion.hostname}]:${server.port} (already in use?); http://localhost may not reach this server`);
    }
  }
  for (const line of lines) console.log(line);
  // The tunnel keeps the IPv4 loopback origin: cloudflared has always
  // forwarded there, and a dual-stack hostname would change the origin URL.
  const tunnelServer = { hostname: primaryOptions.hostname, port: server.port };
  const tunnelWarning = tunnelBlockedByTls(serveOptions);
  if (tunnelWarning) {
    console.warn(tunnelWarning);
    // initTunnel also starts the cron scheduler; keep that running.
    void startScheduler();
    if (await disableTunnel(tunnelServer, tunnelWarning)) {
      console.log("Stopped the tunnel a previous http run left on this port (see tunnel.log)");
    }
  } else {
    void initTunnel(tunnelServer);
  }
  return server;
}

if (import.meta.main) {
  await start();
}
