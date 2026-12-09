import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { staticHandler } from "./static";
import { APP_NAME, REDIRECTS } from "../config/constants";
import { isCsrfSafe, requireAuth } from "../lib/web/auth";
import { initTunnel } from "../lib/tunnel";
import { registerServerAutoLazy } from "./server-auto-lazy";
import React from "react";
import RootLayout, { renderDocument } from "../web/layout";
import AppShell from "../lib/web/app-shell";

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

export interface StartOptions {
  port?: number;
  host?: string;
  includeOffline?: boolean;
}

export function createApp(): Hono {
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
      const loadData = typeof mod.loadData === "function" ? mod.loadData : async () => ({});
      const params = c.req.param() as Record<string, string>;
      const data = await loadData({ params, name: params.name, request: c.req.raw });
      const title = pageTitle(route, params);
      const relDir = relDirFromFilePath(filePath);
      const { scripts, preloads } = await clientAssetsFor(relDir);
      const location = pageLocation(c.req.url);
      // Client-side navigation (AppShell): the same props as JSON, no HTML.
      if (wantsPageJson(c.req.header("Accept"))) {
        c.header("Vary", "Accept");
        c.header("Cache-Control", "no-store");
        return c.json({
          themePath: scripts.length ? relDir : null,
          entry: scripts[0] ?? null,
          // Server-only pages never serialize loadData to the browser; the
          // shell falls back to a full load for them (themePath null).
          props: scripts.length ? data || {} : null,
          title,
          currentLocation: location,
        });
      }
      // Pages with a client bundle render inside AppShell, exactly the tree
      // the browser hydrates (see HYDRATE_CLIENT_SOURCE in tools/build-client).
      const pageEl = scripts.length
        ? React.createElement(AppShell, { themePath: relDir, Component: Page, props: data || {}, location })
        : React.createElement(Page, data || {});
      // Only routes with a graph entry need serialized boot props.
      let html = await renderDocument({ title, children: pageEl, bootProps: scripts.length ? data : undefined });
      // HTML and JSON share the URL: keep caches from mixing them up.
      c.header("Vary", "Accept");
      const tags = [
        ...preloads.map((url) => `<link rel="modulepreload" href="${Bun.escapeHTML(url)}">`),
        ...scripts.map((url) => `<script type="module" src="${Bun.escapeHTML(url)}"></script>`),
      ].join("");
      if (tags) html = html.replace("</body>", tags + "</body>");
      return c.html(html);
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

export function start(options: StartOptions = {}): ReturnType<typeof Bun.serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const host = options.host ?? "127.0.0.1";

  // SSR must see the same lazy/Suspense tree as the built client bundle, or
  // hydration fails (React #418). No-op when serving the pre-transformed dist/.
  registerServerAutoLazy();
  const app = createApp();

  const server = Bun.serve({
    fetch: app.fetch,
    port,
    hostname: host,
    // SSE streams stay open with no data for long stretches; disable Bun's
    // default 10s idle timeout so they aren't cut mid-chunk.
    idleTimeout: 255,
  });
  console.log(`${APP_NAME} server listening on http://${host}:${port}`);
  void initTunnel(server);
  return server;
}

if (import.meta.main) {
  start({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? "127.0.0.1" });
}