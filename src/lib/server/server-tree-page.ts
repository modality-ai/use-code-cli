import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { hasModuleList, loadModule, moduleExists } from "./module-loader";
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
 * INFO: Renders server component pages (design: src/lib/web/server-tree.ts). page.tsx output becomes a
 * payload ({ __tree }) sent as the page's props: boot props on a full load, the JSON body on client navigation.
 */

/**
 * REASON: Mirrors the exclusion in isServerTreePage (tools/build-client.ts), so a stale server-tree.json
 * entry never runs a page still on the client-entry API (loadData or clientEntry) as a server component.
 */
export function isClientEntryPage(mod: { loadData?: unknown; clientEntry?: unknown }): boolean {
  return typeof mod.loadData === "function" || mod.clientEntry !== undefined;
}

/**
 * REASON: A page the build has not seen, or saw as another kind, would render against the wrong browser entry
 * and silently never hydrate, so this returns the error to show, or undefined when the build can serve it.
 */
export function staleBuildError(
  relDir: string,
  manifest: ServerTreeManifest,
  clientEntryPage: boolean,
  page: unknown,
): string | undefined {
  const rebuild = `(missing or stale client build; rebuild the client: bun run build:client)`;
  const unlisted = `server tree: ${relDir} is a server component but ${SERVER_TREE_MANIFEST} does not list it ${rebuild}`;
  // REASON: Without the build's page index, only an async page is known to be a server component.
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

/** INFO: The build's server-tree manifest, re-read when the file's mtime changes; empty when the file is absent. */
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
 * INFO: Maps "src/web/x/Y.tsx" to a file under `webDir` and "src/lib/x/Y.tsx" to one under its sibling lib dir.
 * The file is .tsx or .ts in a source checkout and .js in the dist/ build.
 */
export function resolveWebModule(webDir: string, file: string): string {
  const lib = /^src\/lib\//.test(file);
  const base = lib ? join(webDir, "..", "lib") : webDir;
  const rel = file.replace(/^src\/(?:web|lib)\//, "").replace(/\.tsx?$/, "");
  for (const ext of [".tsx", ".ts", ".js"]) {
    const candidate = join(base, rel + ext);
    if (moduleExists(candidate)) return candidate;
  }
  throw new Error(`server tree: client module ${file} not found under ${webDir}`);
}

/**
 * INFO: Resolved path -> the module namespace that a registry or index took its components from.
 * Components are matched by identity, so they are valid only while these instances are the live ones.
 */
type LoadedModules = Map<string, object>;

/**
 * REASON: bun --hot, or bun test reaching a file through a symlink, can evaluate a module again. The page then passes
 * components the registry has never seen, which would run as server components ("Invalid hook call").
 * Checking every module is affordable because import() of a loaded path is cheap.
 */
async function stillLoaded(loaded: LoadedModules): Promise<boolean> {
  for (const [path, namespace] of loaded) {
    try {
      if ((await loadModule(path)) !== namespace) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * INFO: Returns each module's listed exports, keyed "file#export".
 * A listed export that the module does not have means the client build and the source do not match.
 */
export async function loadClientRegistry(
  modules: ClientModule[],
  resolveFile: (file: string) => string,
  options: { skipUnloadable?: boolean; loaded?: LoadedModules } = {},
): Promise<ClientRegistry> {
  const registry: ClientRegistry = {};
  for (const { file, exports } of modules) {
    // REASON: skipUnloadable is for the app-wide index, which only feeds the unregistered-component check.
    // There one bad entry is skipped with a warning, because throwing would fail every route.
    const skip = (reason: string) =>
      console.warn(`server tree: skipped ${reason} in the unregistered-component check`);
    let mod: Record<string, unknown>;
    try {
      const path = resolveFile(file);
      mod = await loadModule(path);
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

/**
 * REASON: AppShell renders this component as the page of a server-tree route. It decodes the payload with the same
 * registry that the route's browser root uses, so the server and browser trees match.
 */
export function serverTreeView(registry: ClientRegistry): React.ComponentType<{ __tree?: TreeNode }> {
  return function ServerTreeView({ __tree }: { __tree?: TreeNode }) {
    return React.createElement(React.Fragment, null, decodePayload(__tree ?? null, registry));
  };
}

/**
 * REASON: A lookup imports only modules the server has already evaluated (require.cache). A component can reach the
 * tree only from a module that ran, so nothing is missed, and a module that would throw on the server is never imported.
 * The executable has one bundle and no require.cache entries, so there the first lookup imports every listed module.
 */
export function lazyClientIndex(modules: ClientModule[], resolveFile: (file: string) => string): ClientIndex {
  const ids = new Map<unknown, string>();
  const unchecked = new Map(modules.map((module) => [module.file, module]));
  // REASON: Keeps the instance each module was indexed from, so a module that was evaluated again
  // (see stillLoaded) can be found and its new components indexed.
  const indexed = new Map<string, { module: ClientModule; loaded: LoadedModules }>();
  // REASON: require.cache keys a module by its import path or by its real path (/var and /private/var both
  // occur), so both spellings are checked.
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
  // REASON: Every lookup waits for all loads started so far, so a lookup racing another one never misses
  // a module that the other took off `unchecked`.
  let loaded = Promise.resolve();
  return async (type) => {
    const ready: ClientModule[] = [];
    for (const [file, module] of unchecked) {
      if (!hasModuleList() && !pathsOf(file).some((path) => path in require.cache)) continue;
      unchecked.delete(file);
      ready.push(module);
    }
    if (ready.length > 0) loaded = loaded.then(() => index(ready));
    await loaded;
    if (ids.has(type)) return ids.get(type);
    // REASON: A missing type may be a new instance of an indexed component, so changed modules are indexed again.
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

/** REASON: Keyed by route dir, so a rebuild replaces a route's entry instead of adding another. */
const routes = new Map<string, { key: string; route: Promise<ServerTreeRoute>; loaded: LoadedModules }>();
let allClients: { key: string; index: ClientIndex } | undefined;

/**
 * INFO: Returns undefined for a route the manifest does not list. A route is loaded once per manifest content,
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
  // REASON: A failed load is dropped from the cache, so the next request retries (for example after a rebuild).
  route.catch(() => {
    if (routes.get(routeDir) === entry) routes.delete(routeDir);
  });
  routes.set(routeDir, entry);
  return route;
}

/** INFO: Runs the server page and returns { __tree }, the props for AppShell and the browser. */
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
