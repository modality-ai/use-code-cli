import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import {
  clientRefId,
  decodePayload,
  registrationOrder,
  renderToPayload,
  SERVER_TREE_MANIFEST,
  type ClientIndex,
  type ClientModule,
  type ClientRegistry,
  type SearchParams,
  type ServerTreeManifest,
  type TreeNode,
} from "../web/server-tree";

/**
 * Server component pages, server side (design: src/lib/web/server-tree.ts).
 *
 * For a server-tree route (listed in the build's server-tree.json; the build
 * derives them with isServerTreePage in tools/build-client.ts), page.tsx is a
 * server component: it runs here with { params, searchParams }, may be async,
 * and its output becomes a payload ({ __tree }) that travels as the page's
 * props - boot props on a full load, the JSON body on client navigation. The
 * HTML is rendered from the decoded payload, with the same registry the
 * route's browser root decodes it with, so both trees match.
 * The build's server-tree.json (ServerTreeManifest) lists each route's
 * registry and every client module in the app.
 */

/**
 * A page module still on the client-entry API (loadData or clientEntry): the
 * server-side mirror of isServerTreePage's exclusion in tools/build-client.ts,
 * so a stale server-tree.json entry never runs such a page as a server component.
 */
export function isClientEntryPage(mod: { loadData?: unknown; clientEntry?: unknown }): boolean {
  return typeof mod.loadData === "function" || mod.clientEntry !== undefined;
}

/**
 * Why the client build cannot serve this page, or undefined when it can. A
 * page the build has not seen, or saw as another kind, would otherwise render
 * against the wrong browser entry (or none) and silently never hydrate.
 * Without the build's page index, only an async page is known to be a server
 * component.
 */
export function staleBuildError(
  relDir: string,
  manifest: ServerTreeManifest,
  clientEntryPage: boolean,
  page: unknown,
): string | undefined {
  const rebuild = `(missing or stale client build; rebuild the client: bun run build:client)`;
  const unlisted = `server tree: ${relDir} is a server component but ${SERVER_TREE_MANIFEST} does not list it ${rebuild}`;
  if (!manifest.pages) {
    const isAsync = typeof page === "function" && page.constructor.name === "AsyncFunction";
    return !clientEntryPage && isAsync ? unlisted : undefined;
  }
  const kind = manifest.pages[relDir];
  if (kind === undefined) return `server tree: ${relDir} is a page ${SERVER_TREE_MANIFEST} does not know ${rebuild}`;
  if (!clientEntryPage && kind === "client-entry") return unlisted;
  if (clientEntryPage && kind === "server-tree") {
    return `server tree: ${relDir} is a client-entry page but ${SERVER_TREE_MANIFEST} lists it as a server component ${rebuild}`;
  }
  return undefined;
}

let cached: { path: string; mtime: number; manifest: ServerTreeManifest } | undefined;

/** The build's server-tree manifest, re-read when the file changes; empty when absent. */
export function readServerTreeManifest(path: string): ServerTreeManifest {
  let mtime = -1;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {}
  if (cached && cached.path === path && cached.mtime === mtime) return cached.manifest;
  let manifest: ServerTreeManifest = { routes: {}, clients: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object") {
      manifest = {
        routes: parsed.routes && typeof parsed.routes === "object" ? parsed.routes : {},
        clients: Array.isArray(parsed.clients) ? parsed.clients : [],
      };
      if (parsed.pages && typeof parsed.pages === "object") manifest.pages = parsed.pages;
    }
  } catch {}
  cached = { path, mtime, manifest };
  return manifest;
}

/**
 * Where a module id's file is: "src/web/x/Y.tsx" under `webDir`, and
 * "src/lib/x/Y.tsx" (a shared "use client" component a page imports) under
 * its sibling lib dir, as .tsx / .ts from a source checkout or .js from the
 * dist/ build.
 */
export function resolveWebModule(webDir: string, file: string): string {
  const lib = /^src\/lib\//.test(file);
  const base = lib ? join(webDir, "..", "lib") : webDir;
  const rel = file.replace(/^src\/(?:web|lib)\//, "").replace(/\.tsx?$/, "");
  for (const ext of [".tsx", ".ts", ".js"]) {
    const candidate = join(base, rel + ext);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`server tree: client module ${file} not found under ${webDir}`);
}

/**
 * The module instances a registry or index was built from: resolved path ->
 * the namespace its components came from. The components are matched by
 * identity, so they are only valid while these instances are the live ones.
 */
type LoadedModules = Map<string, object>;

/**
 * Whether every module is still the instance it was loaded as. A module can
 * be evaluated again in a running process: bun --hot re-runs an edited client
 * module and its importers (the page), but not this file, and bun test runs a
 * file again when it is reached twice (through a symlinked source dir; the
 * repo's own is ignored in bunfig.toml). The page then
 * passes components the registry has never seen, and they would run as
 * server components ("Invalid hook call"). import() of a loaded path is cheap.
 */
async function stillLoaded(loaded: LoadedModules): Promise<boolean> {
  for (const [path, namespace] of loaded) {
    try {
      if ((await import(path)) !== namespace) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * A registry: each module's listed exports by "file#export", imported for
 * real. A listed export the module does not have is a build/source mismatch.
 */
export async function loadClientRegistry(
  modules: ClientModule[],
  resolveFile: (file: string) => string,
  options: { skipUnloadable?: boolean; loaded?: LoadedModules } = {},
): Promise<ClientRegistry> {
  const registry: ClientRegistry = {};
  for (const { file, exports } of modules) {
    // The app-wide index only feeds the unregistered-component check: a
    // module or export it cannot load is skipped there with a warning, never
    // in a route's own registry (one bad entry would fail every route).
    const skip = (reason: string) =>
      console.warn(`server tree: skipped ${reason} in the unregistered-component check`);
    let mod: Record<string, unknown>;
    try {
      const path = resolveFile(file);
      mod = await import(path);
      options.loaded?.set(path, mod);
    } catch (error) {
      if (!options.skipUnloadable) throw error;
      skip(`client module ${file}: ${(error as Error).message}`);
      continue;
    }
    for (const name of registrationOrder(exports)) {
      const value = mod[name];
      if (value === undefined) {
        if (options.skipUnloadable) {
          skip(`${file} export "${name}" (not found)`);
          continue;
        }
        throw new Error(`server tree: ${file} has no export "${name}" (rebuild the client: bun run build:client)`);
      }
      registry[clientRefId(file, name)] = value as ClientRegistry[string];
    }
  }
  return registry;
}

/** The decoded payload as a component: the page AppShell renders for a server-tree route. */
export function serverTreeView(registry: ClientRegistry): React.ComponentType<{ __tree?: TreeNode }> {
  return function ServerTreeView({ __tree }: { __tree?: TreeNode }) {
    return React.createElement(React.Fragment, null, decodePayload(__tree ?? null, registry));
  };
}

/**
 * The app-wide client index, loaded on demand: a lookup imports only the
 * modules the server has already evaluated (require.cache). A component can
 * only reach the tree from a module that ran, so nothing is missed, and a
 * module no request touched - one that would throw on the server, say - is
 * never imported. Unloadable entries are skipped with a warning, as before.
 */
export function lazyClientIndex(modules: ClientModule[], resolveFile: (file: string) => string): ClientIndex {
  const ids = new Map<unknown, string>();
  const unchecked = new Map(modules.map((module) => [module.file, module]));
  // Per indexed module, the instance it was indexed from: a re-evaluated
  // module (see stillLoaded) is indexed again, so its new components are known.
  const indexed = new Map<string, { module: ClientModule; loaded: LoadedModules }>();
  // require.cache keys a module by the path it was imported with or by its
  // real path (seen both ways: /var vs /private/var), so check both spellings.
  const paths = new Map<string, string[]>();
  const pathsOf = (file: string) => {
    if (!paths.has(file)) {
      try {
        const path = resolveFile(file);
        paths.set(file, [path, realpathSync(path)]);
      } catch {
        paths.set(file, []);
      }
    }
    return paths.get(file)!;
  };
  const index = async (ready: ClientModule[]) => {
    for (const module of ready) {
      const loaded: LoadedModules = new Map();
      const registry = await loadClientRegistry([module], resolveFile, { skipUnloadable: true, loaded });
      indexed.set(module.file, { module, loaded });
      for (const [id, component] of Object.entries(registry)) if (!ids.has(component)) ids.set(component, id);
    }
  };
  const reevaluated = async () => {
    const stale: ClientModule[] = [];
    for (const { module, loaded } of indexed.values()) if (!(await stillLoaded(loaded))) stale.push(module);
    return stale;
  };
  // Every lookup waits for all loads started so far, so a lookup racing
  // another one never misses a module the other took off `unchecked`.
  let loaded = Promise.resolve();
  return async (type) => {
    const ready: ClientModule[] = [];
    for (const [file, module] of unchecked) {
      if (!pathsOf(file).some((path) => path in require.cache)) continue;
      unchecked.delete(file);
      ready.push(module);
    }
    if (ready.length > 0) loaded = loaded.then(() => index(ready));
    await loaded;
    if (ids.has(type)) return ids.get(type);
    // A miss: it may be a new instance of an indexed component.
    loaded = loaded.then(async () => index(await reevaluated()));
    await loaded;
    return ids.get(type);
  };
}

interface ServerTreeRoute {
  registry: ClientRegistry;
  clientComponents: ClientIndex;
  View: React.ComponentType<{ __tree?: TreeNode }>;
}

/** One entry per route dir: a rebuild replaces it instead of adding another. */
const routes = new Map<string, { key: string; route: Promise<ServerTreeRoute>; loaded: LoadedModules }>();
let allClients: { key: string; index: ClientIndex } | undefined;

/**
 * A server-tree route's registry, the app-wide client index and its view,
 * loaded once per manifest content (a rebuild with different modules reloads)
 * and again when one of its modules was evaluated again (see stillLoaded).
 */
export function serverTreeRoute(
  routeDir: string,
  manifest: ServerTreeManifest,
  resolveFile: (file: string) => string,
): Promise<ServerTreeRoute> | undefined {
  const modules = manifest.routes[routeDir];
  if (!modules) return undefined;
  const clientsKey = JSON.stringify(manifest.clients);
  if (!allClients || allClients.key !== clientsKey) {
    allClients = { key: clientsKey, index: lazyClientIndex(manifest.clients, resolveFile) };
  }
  const key = `${JSON.stringify(modules)}\n${clientsKey}`;
  const cachedRoute = routes.get(routeDir);
  if (cachedRoute?.key === key) {
    return cachedRoute.route.then(async (route) => {
      if (await stillLoaded(cachedRoute.loaded)) return route;
      if (routes.get(routeDir) === cachedRoute) routes.delete(routeDir);
      return serverTreeRoute(routeDir, manifest, resolveFile)!;
    });
  }
  const clientComponents = allClients.index;
  const loaded: LoadedModules = new Map();
  const route = (async () => {
    const registry = await loadClientRegistry(modules, resolveFile, { loaded });
    return { registry, clientComponents, View: serverTreeView(registry) };
  })();
  const entry = { key, route, loaded };
  // Never cache a failure: the next request retries (e.g. after a rebuild).
  route.catch(() => {
    if (routes.get(routeDir) === entry) routes.delete(routeDir);
  });
  routes.set(routeDir, entry);
  return route;
}

/** Run the server page and return its props for AppShell and the browser: { __tree }. */
export async function renderServerTreeProps(
  Page: React.ComponentType<any>,
  pageProps: { params: Record<string, string>; searchParams: SearchParams },
  route: Pick<ServerTreeRoute, "registry" | "clientComponents">,
): Promise<{ __tree: TreeNode }> {
  const __tree = await renderToPayload(React.createElement(Page, pageProps), route.registry, {
    clientComponents: route.clientComponents,
  });
  return { __tree };
}
