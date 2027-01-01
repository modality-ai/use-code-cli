import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { staticHandler } from "./static";
import { APP_NAME, REDIRECTS } from "../config/constants";
import { isCsrfSafe, requireAuth } from "../lib/web/auth";
import { htmlResponse, jsonResponse } from "../lib/web/gzip";
import { disableTunnel, initTunnel } from "../lib/tunnel";
import { loadNamedTunnelHost } from "../lib/tunnel-named";
import { ensureDevCert } from "../lib/dev-cert";
import { startScheduler } from "./scheduler";
import { registerServerAutoLazy } from "../lib/server/server-auto-lazy";
import React from "react";
import RootLayout, { renderDocument } from "../web/layout";
import AppShell from "../lib/web/app-shell";
import { isSidebarCollapsed } from "../lib/web/sidebar-state";
import {
  isClientEntryPage,
  readServerTreeManifest,
  renderServerTreeProps,
  resolveWebModule,
  serverTreeRoute,
  staleBuildError,
} from "../lib/server/server-tree-page";
import { SERVER_TREE_MANIFEST, searchParamsOf } from "../lib/web/server-tree";
import { PAGE_FILE } from "../lib/web/web-routes";
import { clientDistFile, codeRoot } from "../lib/app-root";
import { discoverRoutes, loadModule } from "../lib/server/module-loader";
import { DEFAULT_PORT, serverPort } from "../lib/server/server-port";

/** INFO: Returns the web-relative dir that keys client-manifest.json, for both src/ and dist/ paths. */
export function relDirFromFilePath(filePath: string): string {
  const rootWeb = /(?:^|\/)(?:src|dist)\/web\//.exec(filePath) ?? /(?:^|\/)web\//.exec(filePath);
  if (!rootWeb) return "";
  const rest = filePath.slice(rootWeb.index + rootWeb[0].length);
  const lastSlash = rest.lastIndexOf("/");
  return lastSlash === -1 ? "" : rest.slice(0, lastSlash);
}

/** INFO: Client-side navigation sends an Accept header with only JSON; browsers ask for HTML. */
export function wantsPageJson(accept: string | undefined | null): boolean {
  const value = String(accept || "").toLowerCase();
  return value.includes("application/json") && !value.includes("text/html");
}

/** INFO: Path and search of a page request, without `--r`, the ajax cache-busting param. */
export function pageLocation(href: string): string {
  const url = new URL(href);
  // REASON: Deleting a param re-serializes the query and changes its encoding (%20 becomes +), so the query is
  // changed only when `--r` is present. Otherwise the location would not match the browser's.
  if (url.searchParams.has("--r")) url.searchParams.delete("--r");
  return url.pathname + url.search;
}

/**
 * INFO: `relDir` is a web-relative route dir such as "my/session/[name]"; "" is the root dir (src/web/layout.tsx).
 * The returned layout files are ordered outermost first, as in Next.js nested layouts.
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

const webDir = join(codeRoot(), "web");

// INFO: client-manifest.json maps a route dir to its entry script URLs, and client-preloads.json maps it to its
// modulepreload chunks. Both are read again when the manifest's mtime changes, so a rebuild needs no restart.
const manifestPath = clientDistFile("client-manifest.json");
const preloadsPath = clientDistFile("client-preloads.json");
const defaultServerTreeManifestPath = clientDistFile(SERVER_TREE_MANIFEST);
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

const pageRoutes = discoverRoutes(webDir, PAGE_FILE);
const apiRoutes = discoverRoutes(webDir, /^route\.(tsx|ts|jsx|js)$/);
// REASON: Keyed by filesystem dir, not by discoverRoutes' route, because routes turn [name] into :name while
// layoutFilesFor receives dirs from relDirFromFilePath, which keeps [name].
const layoutRoutes = new Map(
  [...discoverRoutes(webDir, /^layout\.(tsx|ts|jsx|js)$/)].map(([, file]) => [relDirFromFilePath(file), file]),
);

/**
 * REASON: tools/build-client.ts writes this same composition (outermost layout first) into the route's browser
 * entry, so the tree the server renders inside AppShell must match it to hydrate.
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
  /**
   * INFO: Serves HTTPS and HTTP/3 with the cached self-signed dev cert, and overrides the HTTPS env var. The default
   * is off: browsers treat http://localhost as a secure context, so plain http needs no cert and shows no warnings.
   */
  https?: boolean;
}

type ServeEnv = Record<string, string | undefined>;

/** INFO: Placeholder for `tls`. buildServeOptions does no I/O, so resolveTls later swaps in the real dev cert. */
export const SELF_SIGNED = "self-signed";

export interface ServeOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  port: number;
  hostname: string;
  idleTimeout: number;
  tls?: TlsPem | typeof SELF_SIGNED;
  http3?: true;
  /** INFO: The extra IPv6 listener that makes the loopback address reachable over both IPv4 and IPv6. */
  companion?: { hostname: string; ipv6Only: true };
}

interface TlsPem {
  key: string;
  cert: string;
}

/** INFO: The options passed to Bun.serve, where `tls` holds a real key and cert instead of SELF_SIGNED. */
type ResolvedServeOptions = Omit<ServeOptions, "tls"> & { tls?: TlsPem };

/** REASON: SSE streams can stay silent for long, and Bun's default of 10 seconds would cut them. 255 is Bun's maximum. */
const IDLE_TIMEOUT_S = 255;

const envFlag = (value: string | undefined): boolean => /^(1|true|yes|on)$/i.test(String(value ?? "").trim());

/** REASON: Reads only its arguments, never process.env, so tests can check the options without starting a server. */
export function buildServeOptions(
  options: StartOptions & { fetch: ServeOptions["fetch"] },
  env: ServeEnv,
): ServeOptions {
  const base: ServeOptions = {
    fetch: options.fetch,
    port: options.port ?? Number(env.PORT ?? DEFAULT_PORT),
    hostname: options.host ?? env.HOST ?? "127.0.0.1",
    idleTimeout: IDLE_TIMEOUT_S,
  };
  // REASON: `localhost` resolves to ::1 first, so an IPv4-only listener leaves http://localhost dead or answered by
  // another program. Binding :: would open the port to the LAN, so a second listener on ::1 is added instead.
  if (base.hostname === "127.0.0.1") base.companion = { hostname: "::1", ipv6Only: true };
  if (!(options.https ?? envFlag(env.HTTPS))) return base;

  // REASON: `http1: false` must not be set, because the TCP listener serves HTTPS/1.1 and advertises h3 through
  // Alt-Svc. reusePort must not be set with http3, because it steals live QUIC connections (oven-sh/bun#49327).
  return { ...base, tls: SELF_SIGNED, http3: true };
}

/**
 * REASON: getLocalProjectUrl (src/lib/tunnel.ts) gives cloudflared an http:// origin, which a TLS listener rejects.
 * Returns the warning to print, or null when the tunnel can run.
 */
export function tunnelBlockedByTls(options: Pick<ServeOptions, "tls">): string | null {
  if (!options.tls) return null;
  return "tunnel disabled: origin requires http but the server serves https (start without --https for tunnel mode)";
}

export async function resolveTls(options: ServeOptions): Promise<ResolvedServeOptions> {
  if (options.tls !== SELF_SIGNED) return { ...options, tls: options.tls };
  const devCert = await ensureDevCert();
  if (devCert.generated) console.log(`Generated self-signed dev cert: ${devCert.certPath}`);
  console.log(`Dev cert SPKI sha256: ${devCert.spkiSha256} (Chromium: --ignore-certificate-errors-spki-list=${devCert.spkiSha256})`);
  return { ...options, tls: { key: devCert.key, cert: devCert.cert } };
}

/** INFO: `port` is the port the server is bound to, so it is never 0. */
export function listeningLines(options: Pick<ServeOptions, "hostname" | "http3"> & { tls?: unknown }, port: number): string[] {
  const scheme = options.tls ? "https" : "http";
  const lines = [`${APP_NAME} server listening on ${scheme}://${options.hostname}:${port}`];
  if (options.http3) lines.push(`HTTP/3 (QUIC) enabled on udp/${options.hostname}:${port} (experimental)`);
  return lines;
}

interface CreateAppOptions {
  /** INFO: Path of server-tree.json; tests point it at a temp dist. */
  serverTreeManifestPath?: string;
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const serverTreeManifestPath = options.serverTreeManifestPath ?? defaultServerTreeManifestPath;
  const app = new Hono();
  app.use("*", staticHandler);

  app.use("/my/*", async (c, next) => {
    // REASON: Browsers always send Origin on state-changing requests, so this check stops cross-site request forgery.
    // It runs before auth, so a forged request is rejected even when the user is signed in.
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
      const mod: any = await loadModule(filePath);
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
      const mod: any = await loadModule(filePath);
      const Page = mod.default;
      const params = c.req.param() as Record<string, string>;
      const relDir = relDirFromFilePath(filePath);
      // INFO: treeRoute is set when page.tsx is a server component, which the build lists in server-tree.json
      // (isServerTreePage in tools/build-client.ts). Its rendered output becomes the page's props ({ __tree }).
      const clientEntryPage = isClientEntryPage(mod);
      const treeManifest = readServerTreeManifest(serverTreeManifestPath);
      const treeRoute = clientEntryPage
        ? undefined
        : serverTreeRoute(relDir, treeManifest, (file) => resolveWebModule(webDir, file));
      const staleBuild = treeRoute ? undefined : staleBuildError(relDir, treeManifest, clientEntryPage, Page);
      if (staleBuild) throw new Error(staleBuild);
      let data: any;
      let PageView: React.ComponentType<any> = Page;
      if (treeRoute) {
        const tree = await treeRoute;
        const searchParams = searchParamsOf(new URL(c.req.url));
        data = await renderServerTreeProps(Page, { params, searchParams }, tree);
        PageView = tree.View;
      } else {
        // INFO: loadData runs only on the server; tools/strip-server-exports.ts removes it from the browser bundle.
        const loadData = typeof mod.loadData === "function" ? mod.loadData : async () => ({});
        data = await loadData({ params, name: params.name, request: c.req.raw });
      }
      // INFO: A page exports documentTitle to build its title from its data, such as a session's name instead of its id.
      const title: string = typeof mod.documentTitle === "function" ? mod.documentTitle(data) : pageTitle(route, params);
      const { scripts, preloads } = await clientAssetsFor(relDir);
      const location = pageLocation(c.req.url);
      if (wantsPageJson(c.req.header("Accept"))) {
        // REASON: Page props can carry transcript entries, which are large, so jsonResponse gzips them.
        return jsonResponse(c.req.raw, {
          themePath: scripts.length ? relDir : null,
          entry: scripts[0] ?? null,
          // REASON: A server-only page's loadData result must not reach the browser, so props is null.
          // AppShell does a full page load when themePath is null.
          props: scripts.length ? data || {} : null,
          title,
          currentLocation: location,
        }, { headers: { Vary: "Accept", "Cache-Control": "no-store" } });
      }
      let pageEl: React.ReactElement;
      if (scripts.length) {
        // REASON: #root's first content must stay AjaxPage's Suspense marker, or the browser cannot hydrate the shell.
        // Nested layouts therefore go inside AppShell, around the page, as in the route's browser entry
        // (tools/build-client.ts).
        const layouts: React.ComponentType<any>[] = [];
        for (const layoutFile of layoutFilesFor(relDir, layoutRoutes)) {
          const Layout: any = (await loadModule(layoutFile)).default;
          if (Layout && Layout !== RootLayout) layouts.push(Layout);
        }
        pageEl = React.createElement(AppShell, {
          themePath: relDir,
          Component: withLayouts(PageView, layouts),
          props: data || {},
          location,
          // REASON: The server reads the sidebar cookie so that the first paint already shows a collapsed sidebar.
          sidebarCollapsed: isSidebarCollapsed(c.req.header("cookie")),
        });
      } else {
        pageEl = React.createElement(PageView, data || {});
        for (const layoutFile of layoutFilesFor(relDir, layoutRoutes).reverse()) {
          const Layout: any = (await loadModule(layoutFile)).default;
          // REASON: The root layout is the <html> document shell, which renderDocument applies.
          if (Layout === RootLayout) continue;
          pageEl = React.createElement(Layout, null, pageEl);
        }
      }
      // REASON: Only a route with a browser entry hydrates, so only that route needs serialized boot props.
      let html = await renderDocument({ title, children: pageEl, bootProps: scripts.length ? data : undefined });
      const tags = [
        ...preloads.map((url) => `<link rel="modulepreload" href="${Bun.escapeHTML(url)}">`),
        ...scripts.map((url) => `<script type="module" src="${Bun.escapeHTML(url)}"></script>`),
      ].join("");
      if (tags) html = html.replace("</body>", tags + "</body>");
      // REASON: HTML and JSON share one URL, so Vary stops caches from mixing them up.
      return htmlResponse(c.req.raw, html, { headers: { Vary: "Accept" } });
    });
  }

  const registeredWildcards = new Set<string>();
  for (const [from, to] of Object.entries(REDIRECTS)) {
    app.get(from, (c) => c.redirect(to));
    // REASON: A redirect also covers the paths below it, but only when the source has child pages. Otherwise a simple
    // redirect such as /login -> /passkey would become a catch-all for /login/*.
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

async function rebuildMethodsDir(): Promise<void> {
  const { aiTool } = await import("../scripts");
  try {
    const result = (await aiTool.execute({ command: "methods", init: true })) as { success?: boolean; message?: string };
    if (!result.success) console.warn(`[mcp] methods folder not rebuilt: ${result.message}`);
  } catch (error) {
    // REASON: Only /mcp needs the methods folder, so a failure here must not stop the web server from starting.
    console.warn(`[mcp] methods folder not rebuilt: ${(error as Error).message}`);
  }
}

export async function start(options: StartOptions = {}): Promise<ReturnType<typeof Bun.serve>> {
  // REASON: SSR must see the same lazy/Suspense tree as the built client bundle, or hydration fails (React #418).
  // The call does nothing when the server runs from dist/, which is already transformed.
  registerServerAutoLazy();
  loadNamedTunnelHost();
  const app = createApp();
  // REASON: @modality-counter/core takes about 100 ms to load, so a top-level import would slow every test that
  // imports createApp.
  const { initMcp } = await import("./mcp-server");
  // REASON: initMcp reads the methods folder, so the folder must be rebuilt first.
  await rebuildMethodsDir();
  initMcp(app);
  const serveOptions = await resolveTls(buildServeOptions({ ...options, port: options.port ?? serverPort(), fetch: app.fetch }, process.env));

  const { companion, ...primaryOptions } = serveOptions;
  const server = Bun.serve(primaryOptions);
  const lines = listeningLines(serveOptions, server.port ?? serveOptions.port);
  if (companion) {
    try {
      Bun.serve({ ...primaryOptions, hostname: companion.hostname, ipv6Only: true } as typeof primaryOptions);
      lines.push(`${APP_NAME} also listening on http://[${companion.hostname}]:${server.port} (localhost resolves to ::1)`);
    } catch {
      // REASON: Another program may hold [::1]:port. The IPv4 listener still serves, so this is only a warning.
      lines.push(`warning: could not listen on [${companion.hostname}]:${server.port} (already in use?); http://localhost may not reach this server`);
    }
  }
  for (const line of lines) console.log(line);
  // REASON: cloudflared forwards to the IPv4 loopback address; a dual-stack hostname would change the origin URL.
  const tunnelServer = { hostname: primaryOptions.hostname, port: server.port };
  const tunnelWarning = tunnelBlockedByTls(serveOptions);
  if (tunnelWarning) {
    console.warn(tunnelWarning);
    // REASON: initTunnel normally starts the cron scheduler, so it is started here when the tunnel is disabled.
    void startScheduler();
    if (await disableTunnel(tunnelServer, tunnelWarning)) {
      console.log("Stopped the tunnel a previous http run left on this port (see tunnel.log)");
    }
  } else {
    // REASON: An unhandled rejection ends the process, and a tunnel problem must not stop the web server.
    initTunnel(tunnelServer).catch((error) => console.warn(`[tunnel] not started: ${(error as Error).message}`));
  }
  return server;
}

if (import.meta.main) {
  await start();
}
