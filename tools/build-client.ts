// Build browser client bundles for the web layer (Next.js App Router-like).
//
// Client boundaries come from the page import graph built by buildClientGraph().
// One root entry ships per client route: a single derived/declared boundary, or
// a generated __ClientRoot that renders multiple boundaries in SSR order.
// client-manifest.json maps route dir -> one entry script URL for server injection.
// (build-css.ts has its own manifest.json — never clobber it.)

import { mkdtempSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { writeCompressedVariants } from "./compress-static";
import { applyAutoLazy, directiveEnd, resolveSource } from "./auto-lazy";
import { stripServerExports } from "./strip-server-exports";
import {
  clientRefId,
  registrationOrder,
  SERVER_TREE_MANIFEST,
  type ClientModule,
  type PageKind,
  type ServerTreeManifest,
} from "../src/lib/web/server-tree";

const SRC_ROOT = "src/web";
/**
 * Shared code a server page may import "use client" components from. Read
 * only for the server tree (a page's client modules and the app-wide index):
 * pages, routes, the client closure, auto-lazy and the hook check stay
 * src/web's (see buildClientGraph).
 */
const LIB_ROOT = "src/lib";
const OUT_DIR = "public/dist";
/** The server-tree payload encoder / decoder the generated roots import. */
const SERVER_TREE_REL = "src/lib/web/server-tree.ts";

/** What the server reads for server-tree routes (public/dist/server-tree.json). */
export function serverTreeManifest(
  graph: Pick<ClientGraph, "routes" | "serverOnlyPages">,
  sources: SourceFiles,
  libSources: SourceFiles = {},
): ServerTreeManifest {
  const routes: Record<string, ClientModule[]> = {};
  const kinds: Array<[string, PageKind]> = graph.serverOnlyPages.map((pageFile) => [
    posix.dirname(posix.relative(SRC_ROOT, pageFile)),
    "server-only",
  ]);
  for (const route of graph.routes) {
    if (route.serverTree) routes[route.routeDir] = route.clientModules ?? [];
    kinds.push([route.routeDir, route.serverTree ? "server-tree" : "client-entry"]);
  }
  kinds.sort(([a], [b]) => a.localeCompare(b));
  return { routes, clients: clientModuleIndex({ ...libSources, ...sources }), pages: Object.fromEntries(kinds) };
}

export type SourceFiles = Record<string, string>;
type EntrySource = "derived" | "declared" | "generated";

interface PageBoundaries {
  boundaries: string[];
  entrySource: "derived" | "declared" | "generated";
  serverOnly: boolean;
}

interface RootEntry {
  rootEntry: string;
  entrySource: EntrySource;
  generatedSource?: string;
}

interface RouteClientNode {
  routeDir: string;
  pageFile: string;
  boundaries: string[];
  rootEntry: string;
  entrySource: EntrySource;
  /** Nested layout.tsx files wrapping this route, outermost first (root excluded). */
  layouts: string[];
  clientClosure: string[];
  directiveLeaves: string[];
  /** Server-tree route: the page is a server component (see isServerTreePage). */
  serverTree?: boolean;
  /** Server-tree route: its client modules and their exports (the registry). */
  clientModules?: ClientModule[];
}

interface ClientGraph {
  routes: RouteClientNode[];
  serverOnlyPages: string[];
  orphanClientFiles: string[];
  hooksOutsideGraph: string[];
}

interface BuildPlanItem {
  routeDir: string;
  wrapperRel: string;
  wrapperSource: string;
  generated?: { rel: string; source: string };
}

// First non-comment statement must be exactly 'use client'.
// Validator only: discovery belongs to the page import graph.
export function hasUseClient(code: string): boolean {
  return directiveEnd(code) !== undefined;
}

/** Every .ts / .tsx file under `dir`, by repo-relative path; test dirs skipped when asked. */
function readSourceTree(root: string, dir: string, skipTests: boolean): SourceFiles {
  const sources: SourceFiles = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const abs = join(at, entry.name);
      if (entry.isDirectory()) {
        if (!(skipTests && entry.name === "__tests__")) walk(abs);
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        sources[relative(root, abs).split(sep).join(posix.sep)] = readFileSync(abs, "utf8");
      }
    }
  };
  walk(join(root, dir));
  return sources;
}

/** Read the real src/web tree into the same shape tests use for fixtures. */
export function readWebSources(root = process.cwd()): SourceFiles {
  return readSourceTree(root, SRC_ROOT, false);
}

/**
 * The src/lib modules a server page can reach (tests excluded): passed to
 * buildClientGraph and serverTreeManifest, so a "use client" component in
 * src/lib (e.g. src/lib/web/nav-links.tsx) is a boundary like one in src/web.
 */
export function readLibSources(root = process.cwd()): SourceFiles {
  return readSourceTree(root, LIB_ROOT, true);
}

interface StaticImport {
  specifier: string;
  typeOnly: boolean;
}

// Conservative statement scanner: never evaluates page modules at build time.
function staticImports(code: string): StaticImport[] {
  const imports: StaticImport[] = [];
  let statement = "";
  for (const line of code.split(/\r?\n/)) {
    if (!statement && !/^\s*import\b/.test(line)) continue;
    statement = statement ? `${statement}\n${line}` : line;
    const match = statement.match(/^\s*import\s+(type\s+)?([\s\S]*?)["']([^"']+)["']\s*;?\s*$/);
    if (!match) continue;
    const clause = (match[2] ?? "").trim();
    imports.push({
      specifier: match[3] ?? "",
      typeOnly: Boolean(match[1]) || /^\{\s*type\b[^}]*\}\s*(?:from\s*)?$/.test(clause),
    });
    statement = "";
  }
  return imports;
}

function declaredClientEntry(code: string): string | string[] | undefined {
  const match = code.match(/export\s+const\s+clientEntry\s*=\s*([\s\S]*?);/);
  if (!match) return undefined;
  const literal = (match[1] ?? "").trim().replace(/'/g, '"').replace(/,\s*\]/, "]");
  let value: unknown;
  try {
    value = JSON.parse(literal);
  } catch {
    throw new Error(`invalid clientEntry declaration: ${literal}`);
  }
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) {
    return value;
  }
  throw new Error("clientEntry must be a path string or an ordered string array");
}

/** Direct client imports of a page, in source order; `import type` is ignored. */
export function derivePageBoundaries(
  pageFile: string,
  sources: SourceFiles,
  options: { requireBoundary?: boolean } = {},
): PageBoundaries {
  const code = sources[pageFile];
  if (code === undefined) throw new Error(`page source not found: ${pageFile}`);

  const direct = staticImports(code)
    .filter((entry) => !entry.typeOnly)
    .map((entry) => resolveSource(pageFile, entry.specifier, sources))
    .filter((file): file is string => file !== undefined && hasUseClient(sources[file] ?? ""));

  if (direct.length === 1) return { boundaries: direct, entrySource: "derived", serverOnly: false };

  const declared = declaredClientEntry(code);
  if (direct.length === 0 && declared === undefined) {
    if (options.requireBoundary) {
      throw new Error(`no client boundary on ${pageFile}: add a clientEntry declaration or remove client files from the route dir`);
    }
    return { boundaries: [], entrySource: "derived", serverOnly: true };
  }
  if (declared === undefined) {
    throw new Error(`multiple client boundaries on ${pageFile} require an ordered clientEntry array: ${direct.join(", ")}`);
  }

  const boundaries = (Array.isArray(declared) ? declared : [declared]).map((specifier) => {
    const target = resolveSource(pageFile, specifier, sources);
    if (target === undefined) throw new Error(`clientEntry ${specifier} on ${pageFile} does not resolve`);
    if (!hasUseClient(sources[target] ?? "")) throw new Error(`clientEntry ${specifier} on ${pageFile} lacks "use client"`);
    if (!/\bexport\s+default\b/.test(sources[target] ?? "")) {
      throw new Error(`clientEntry ${specifier} on ${pageFile} lacks a default export`);
    }
    return target;
  });

  return {
    boundaries,
    entrySource: boundaries.length > 1 ? "generated" : "declared",
    serverOnly: false,
  };
}

/** A route's generated browser root: src/web/<routeDir>/__ClientRoot.tsx. */
const clientRootEntry = (routeDir: string) => posix.join(SRC_ROOT, routeDir, "__ClientRoot.tsx");

/** Relative import specifier from one source file to another, extension dropped. */
function specifierFrom(fromFile: string, file: string): string {
  const modulePath = posix.relative(posix.dirname(fromFile), file.replace(/\.tsx?$/, ""));
  return modulePath.startsWith(".") ? modulePath : `./${modulePath}`;
}

/** One browser entry per route; multiple boundaries get a generated aggregator. */
export function buildRootEntry(
  routeDir: string,
  boundaries: string[],
  entrySource: EntrySource = "derived",
  resolveBoundary?: (file: string) => string,
): RootEntry {
  if (boundaries.length === 0) throw new Error(`no client boundaries for route ${routeDir}`);
  if (boundaries.length === 1) return { rootEntry: boundaries[0]!, entrySource };

  const rootEntry = clientRootEntry(routeDir);
  const imports = boundaries.map((boundary, index) => {
    const specifier = resolveBoundary ? resolveBoundary(boundary) : specifierFrom(rootEntry, boundary);
    return `import Boundary${index} from ${JSON.stringify(specifier)};`;
  });
  const body = boundaries
    .map((_, index) => `<Boundary${index} {...(props.boundaries?.[${index}] ?? {})} />`)
    .join("");
  const generatedSource = [
    ...imports,
    `export default function ClientRoot(props: { boundaries?: Record<string, unknown>[] }) {`,
    `  return <>${body}</>;`,
    `}`,
    ``,
  ].join("\n");

  return { rootEntry, entrySource: "generated", generatedSource };
}

function importClosure(starts: string[], sources: SourceFiles): string[] {
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file) || sources[file] === undefined) continue;
    seen.add(file);
    for (const entry of staticImports(sources[file] ?? "")) {
      const target = resolveSource(file, entry.specifier, sources);
      if (target !== undefined) stack.push(target);
    }
    for (const match of (sources[file] ?? "").matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
      const target = resolveSource(file, match[1] ?? "", sources);
      if (target !== undefined) stack.push(target);
    }
  }
  return [...seen].sort();
}

/**
 * Nested layouts for a client route, outermost first: every layout.tsx / .ts
 * from the first segment down to the route's own dir. The root layout
 * (src/web/layout.tsx) is the server's <html> document shell and is never
 * part of a client tree. Same order as layoutFilesFor in src/runner/server.ts,
 * which wraps the server tree identically - that is what keeps hydration
 * parity.
 */
export function routeLayoutFiles(routeDir: string, sources: SourceFiles): string[] {
  const segments = routeDir === "" || routeDir === "." ? [] : routeDir.split("/");
  const layouts: string[] = [];
  for (let i = 1; i <= segments.length; i++) {
    const dir = posix.join(SRC_ROOT, ...segments.slice(0, i));
    const file = [`${dir}/layout.tsx`, `${dir}/layout.ts`].find((candidate) => sources[candidate] !== undefined);
    if (!file) continue;
    // A layout on a client route ships to the browser: server-only imports
    // would break the bundle (or leak server code), so fail the build here.
    const serverOnly = staticImports(sources[file] ?? "").find((entry) =>
      /^(node:|bun(:|$)|react-dom\/server)/.test(entry.specifier),
    );
    if (serverOnly) {
      throw new Error(`layout ${file} wraps client route ${routeDir} but imports server-only "${serverOnly.specifier}"`);
    }
    layouts.push(file);
  }
  return layouts;
}

/**
 * `sources` with a client-entry page replaced by its browser copy (server
 * exports stripped). Fails the build when the browser copy still imports
 * server-only code: that import is used outside loadData.
 */
function browserView(pageFile: string, sources: SourceFiles): SourceFiles {
  const stripped = stripServerExports(sources[pageFile] ?? "");
  if (stripped === undefined) return sources;
  const serverOnly = staticImports(stripped).find((entry) => /^(node:|bun(:|$)|react-dom\/server)/.test(entry.specifier));
  if (serverOnly) {
    throw new Error(`${pageFile} ships to the browser but imports server-only "${serverOnly.specifier}" outside loadData`);
  }
  return { ...sources, [pageFile]: stripped };
}

/**
 * A server page's client modules: every "use client" file the page reaches
 * through value imports, walking through server modules and stopping at each
 * client module (its own imports are browser code, not more references).
 * Sorted, so the registry and the generated root are stable.
 */
export function deriveClientModules(pageFile: string, sources: SourceFiles): string[] {
  if (hasUseClient(sources[pageFile] ?? "")) {
    throw new Error(`${pageFile} is a server-tree page, so it must not start with "use client"`);
  }
  const found = new Set<string>();
  const seen = new Set<string>([pageFile]);
  const stack = [pageFile];
  while (stack.length > 0) {
    const file = stack.pop()!;
    for (const entry of staticImports(sources[file] ?? "")) {
      if (entry.typeOnly) continue;
      const target = resolveSource(file, entry.specifier, sources);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      if (hasUseClient(sources[target] ?? "")) found.add(target);
      else stack.push(target);
    }
  }
  return [...found].sort();
}

/**
 * Whether a page is a server component (a server-tree route), derived from its
 * source - there is no route list to keep in sync. Like the Next.js App
 * Router, the "use client" directive is the only boundary: a page without it
 * is a server component, and the "use client" modules it reaches are its
 * registry (a *.client.tsx name is a convention, not a signal). A page that
 * reaches none is server-only. The one exception is a page still on the
 * client-entry API (loadData or clientEntry), which keeps its client entry.
 */
export function isServerTreePage(pageFile: string, sources: SourceFiles): boolean {
  return serverTreeClientModules(pageFile, sources) !== undefined;
}

/** A server-tree page's client modules (its registry), or undefined for any other page. */
function serverTreeClientModules(pageFile: string, sources: SourceFiles): string[] | undefined {
  const code = sources[pageFile];
  if (code === undefined || hasUseClient(code)) return undefined;
  if (declaredClientEntry(code) !== undefined) return undefined;
  if (moduleExports(code, pageFile).includes("loadData")) return undefined;
  const clientModules = deriveClientModules(pageFile, sources);
  return clientModules.length > 0 ? clientModules : undefined;
}

const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });

/**
 * A module's value export names ("default" for the default export), from the
 * parser rather than a text scan: comments and strings never add a name, and
 * every declarator of `export const a = 1, b = 2` counts. Type exports are
 * skipped. A bare `export * from` hides its names, so it is an error: a
 * client component missing from the registry would run as a server component.
 * It is checked on the transpiled code, where comments are gone.
 */
export function moduleExports(code: string, file = "module"): string[] {
  if (/\bexport\s*\*\s*from\b/.test(tsxTranspiler.transformSync(code))) {
    throw new Error(`${file}: "export * from" in a "use client" module hides its exports; name them (export { A, B } from ...)`);
  }
  return [...tsxTranspiler.scan(code).exports].sort();
}

/**
 * Every "use client" module in src/web, and in src/lib when `sources` holds
 * it (readLibSources), with its exports. The server uses it
 * to tell a client component that is missing from a route's registry (fail)
 * from a server component (run): see renderToPayload's clientComponents.
 */
export function clientModuleIndex(sources: SourceFiles): ClientModule[] {
  return Object.keys(sources)
    .filter((file) => (file.startsWith(`${SRC_ROOT}/`) || file.startsWith(`${LIB_ROOT}/`)) && hasUseClient(sources[file] ?? ""))
    .sort()
    .map((file) => ({ file, exports: moduleExports(sources[file] ?? "", file) }));
}

/**
 * The browser root of a server-tree route: imports the route's client modules
 * into a registry keyed by clientRefId and renders the payload the server sent
 * as props.__tree. Namespace imports only (never a default import), so the
 * build's import transform leaves this file alone.
 */
export function buildServerTreeRootEntry(
  routeDir: string,
  clientModules: ClientModule[],
  resolveModule: (file: string) => string = (file) => specifierFrom(clientRootEntry(routeDir), file),
): RootEntry {
  const rootEntry = clientRootEntry(routeDir);
  const imports = clientModules.map(
    ({ file }, index) => `import * as __client${index}__ from ${JSON.stringify(resolveModule(file))};`,
  );
  const entries = clientModules.flatMap(({ file, exports }, index) =>
    registrationOrder(exports).map(
      (name) => `  ${JSON.stringify(clientRefId(file, name))}: __client${index}__[${JSON.stringify(name)}],`,
    ),
  );
  const generatedSource = [
    `import { decodePayload } from ${JSON.stringify(resolveModule(SERVER_TREE_REL))};`,
    ...imports,
    ``,
    `/** This route's client components, by reference id. */`,
    `export const registry = {`,
    ...entries,
    `};`,
    ``,
    `export default function ServerTreeRoot(props: { __tree?: unknown }) {`,
    `  return decodePayload((props.__tree ?? null) as never, registry);`,
    `}`,
    ``,
  ].join("\n");
  return { rootEntry, entrySource: "generated", generatedSource };
}

function usesHooks(code: string): boolean {
  return /\buse[A-Z]\w*\s*[<(]/.test(code);
}

/**
 * `libSources` (readLibSources) only widen what a server page's walk can
 * reach: its "use client" modules may live in src/lib. Everything else
 * (pages, routes, client closures, orphan and hook checks) reads `sources`,
 * the src/web tree, so no src/lib module becomes a route or trips the check.
 */
export function buildClientGraph(sources: SourceFiles, libSources: SourceFiles = {}): ClientGraph {
  const serverSources = { ...libSources, ...sources };
  const pages = Object.keys(sources).filter((file) => /(^|\/)page\.tsx$/.test(file)).sort();
  const routes: RouteClientNode[] = [];
  const serverOnlyPages: string[] = [];
  const clientFiles = Object.keys(sources)
    .filter((file) => /\.client\.tsx?$/.test(file))
    .sort();

  for (const pageFile of pages) {
    const dir = posix.dirname(pageFile);
    const pageRouteDir = posix.dirname(posix.relative(SRC_ROOT, pageFile));
    const clientModules = serverTreeClientModules(pageFile, serverSources);
    if (clientModules) {
      // A server page never ships: its client modules are the entry's
      // registry, and only they (and the layouts) are browser code.
      const layouts = routeLayoutFiles(pageRouteDir, sources);
      const clientClosure = importClosure([...clientModules, ...layouts], sources);
      routes.push({
        routeDir: pageRouteDir,
        pageFile,
        boundaries: clientModules,
        rootEntry: clientRootEntry(pageRouteDir),
        entrySource: "generated",
        layouts,
        clientClosure,
        directiveLeaves: clientClosure.filter((file) => !clientModules.includes(file) && hasUseClient(sources[file] ?? "")),
        serverTree: true,
        clientModules: clientModules.map((file) => ({ file, exports: moduleExports(serverSources[file] ?? "", file) })),
      });
      continue;
    }
    const hasSiblingClientModule = Object.keys(sources).some(
      (file) => posix.dirname(file) === dir && /\.client\.tsx?$/.test(file),
    );
    const boundariesInfo = derivePageBoundaries(pageFile, sources, { requireBoundary: hasSiblingClientModule });
    if (boundariesInfo.serverOnly) {
      serverOnlyPages.push(pageFile);
      continue;
    }

    const routeDir = posix.dirname(posix.relative(SRC_ROOT, pageFile));
    const root = buildRootEntry(routeDir, boundariesInfo.boundaries, boundariesInfo.entrySource);
    const layouts = routeLayoutFiles(routeDir, sources);
    // A page that is its own client entry ships to the browser, but its
    // loadData (and every import only loadData uses) is stripped first
    // (strip-server-exports.ts, as the bundler plugin does): the closure is
    // the browser's view, so it reads the stripped page.
    const browserSources = boundariesInfo.boundaries.includes(pageFile)
      ? browserView(pageFile, sources)
      : sources;
    // Layouts are in the browser tree, so they (and their imports) belong to
    // the client closure: the auto-lazy transform must see them on both sides.
    const clientClosure = importClosure([...boundariesInfo.boundaries, ...layouts], browserSources);
    routes.push({
      routeDir,
      pageFile,
      boundaries: boundariesInfo.boundaries,
      rootEntry: root.rootEntry,
      entrySource: root.entrySource,
      layouts,
      clientClosure,
      directiveLeaves: clientClosure.filter(
        (file) => !boundariesInfo.boundaries.includes(file) && hasUseClient(sources[file] ?? ""),
      ),
    });
  }

  const inGraph = new Set(routes.flatMap((route) => route.clientClosure));
  return {
    routes,
    serverOnlyPages,
    orphanClientFiles: clientFiles.filter((file) => !inGraph.has(file)),
    hooksOutsideGraph: Object.keys(sources)
      .filter((file) => usesHooks(sources[file] ?? "") && !inGraph.has(file))
      .sort(),
  };
}

/** One URL per route dir; derived from graph entries, so root chunks cannot leak in. */
export function buildManifest(
  routes: Array<Pick<RouteClientNode, "routeDir" | "rootEntry">>,
): Record<string, string[]> {
  const manifest: Record<string, string[]> = {};
  for (const route of routes) {
    if (Object.hasOwn(manifest, route.routeDir)) {
      throw new Error(`duplicate client route dir: ${route.routeDir}`);
    }
    const rel = route.rootEntry.startsWith(`${SRC_ROOT}/`)
      ? route.rootEntry.slice(SRC_ROOT.length + 1)
      : route.rootEntry;
    manifest[route.routeDir] = [`/dist/${rel.replace(/\.tsx?$/, ".js")}`];
  }
  return manifest;
}

/**
 * Content-hash query on each entry URL (`…/X.client.js?v=<hash>`). Entry files
 * keep stable names (routes map to them) while chunks are content-hashed, so a
 * cache that ignores the origin's `no-cache` keeps running an old entry after
 * a rebuild: Cloudflare's Browser Cache TTL rewrote it to max-age=14400 and
 * browsers ran up to 4h-old session code against fresh SSR markup. The static
 * handler serves by path, so the query only changes the cache key.
 * Run after buildPreloadManifest, which keys the metafile by the bare URL.
 */
export function versionManifest(
  manifest: Record<string, string[]>,
  read: (url: string) => Uint8Array | null,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [routeDir, urls] of Object.entries(manifest)) {
    out[routeDir] = urls.map((url) => {
      const bytes = read(url);
      return bytes ? `${url}?v=${Bun.hash(bytes).toString(36)}` : url;
    });
  }
  return out;
}

/** Chunks each route entry needs, so SSR HTML can preload them before hydration. */
export function buildPreloadManifest(
  metafile: Bun.BuildMetafile,
  manifest: Record<string, string[]>,
): Record<string, string[]> {
  const preloads: Record<string, string[]> = {};
  for (const [routeDir, urls] of Object.entries(manifest)) {
    const entry = urls[0];
    if (entry === undefined) continue;
    const entryKey = `.${entry.slice("/dist".length)}`;
    const seen = new Set<string>();
    const visit = (key: string): void => {
      for (const imported of metafile.outputs[key]?.imports ?? []) {
        if (imported.path === entryKey || seen.has(imported.path)) continue;
        seen.add(imported.path);
        visit(imported.path);
      }
    };
    visit(entryKey);
    preloads[routeDir] = [...seen]
      .filter((path) => path.endsWith(".js"))
      .map((path) => `/dist/${path.replace(/^\.\//, "")}`)
      .sort();
  }
  return preloads;
}

/**
 * The bundler's view of src/web sources: a client-entry page loses its server
 * exports (loadData and the imports only it uses: strip-server-exports.ts),
 * and in production heavy imports get the auto transform (tools/auto-lazy.ts).
 */
export function createWebSourcePlugin(options: {
  graph: Pick<ClientGraph, "routes">;
  sources: SourceFiles;
  /** Production builds only: the dev bundle stays untransformed (see the marker). */
  transformImports: boolean;
  root?: string;
}): Bun.BunPlugin {
  // The bundler reports real paths: resolve the root the same way, or a
  // symlinked checkout (or /var -> /private/var) would never match a page and
  // its loadData would ship.
  const root = realpathSync(options.root ?? process.cwd());
  // Client-entry pages ship to the browser, so their server exports must not.
  const entryPages = new Set(
    options.graph.routes.filter((route) => route.boundaries.includes(route.pageFile)).map((route) => route.pageFile),
  );
  return {
    name: "web-sources",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/ }, async (args) => {
        if (!String(args.path).includes("/src/web/")) return undefined;
        let code: string;
        try { code = await Bun.file(args.path).text(); } catch { return undefined; }
        const importerRel = relative(root, args.path).split(sep).join(posix.sep);
        const stripped = entryPages.has(importerRel) ? stripServerExports(code) : undefined;
        const source = stripped ?? code;
        const out = options.transformImports ? applyAutoLazy(source, importerRel, options.sources) : undefined;
        const contents = out ?? stripped;
        return contents === undefined ? undefined : { contents, loader: "tsx" };
      });
    },
  };
}

export const HYDRATE_CLIENT_REL = "__hydrate_client.ts";

/**
 * Build-mode marker read by the src/ server (src/lib/server/server-auto-lazy.ts):
 * `{"autoLazy": true}` means this bundle's tree was auto-lazy transformed, so
 * SSR must apply the same transform or hydration diverges (React #418).
 */
const CLIENT_BUILD_MARKER = "client-build.json";

function listFiles(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => String(name).split(sep).join(posix.sep))
    .filter((rel) => statSync(join(dir, rel)).isFile());
}

/**
 * Moves a successful build from `stagedDir` into `outDir`, then removes client
 * artifacts the new build no longer produces. Building into a staging dir keeps
 * the previous bundle servable during a build and after a failed one; CSS and
 * manifest assets owned by build-css.ts are never touched.
 */
export function publishClientBuild(
  stagedDir: string,
  outDir: string,
  options: { keepMetafile: boolean; keepPreloads: boolean },
): void {
  mkdirSync(outDir, { recursive: true });
  // Rewritten after publishing; absent meanwhile, so a server that loads pages
  // mid-swap never trusts a previous build's mode.
  rmSync(join(outDir, CLIENT_BUILD_MARKER), { force: true });

  const fresh = new Set<string>();
  for (const rel of listFiles(stagedDir)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    // Compressed siblings of the replaced file are stale until recompressed.
    rmSync(`${dest}.gz`, { force: true });
    rmSync(`${dest}.br`, { force: true });
    renameSync(join(stagedDir, rel), dest);
    fresh.add(rel);
  }

  for (const rel of listFiles(outDir)) {
    const isStaleClientJs = /\.(?:js|js\.map)$/.test(rel) && !fresh.has(rel);
    const isStaleJsCompression = /\.js\.(?:gz|br)$/.test(rel) && !fresh.has(rel.replace(/\.(?:gz|br)$/, ""));
    const isStaleMetafile = rel === "client-metafile.json" && !options.keepMetafile;
    const isStalePreloads = rel === "client-preloads.json" && !options.keepPreloads;
    if (isStaleClientJs || isStaleJsCompression || isStaleMetafile || isStalePreloads) {
      rmSync(join(outDir, rel), { force: true });
    }
  }
}

export const HYDRATE_CLIENT_SOURCE = `import React from "react";
import { hydrateRoot } from "react-dom/client";
import AppShell from "@app-shell";
import { claimRoot, SHELL_BUILD } from "@shell-build";

// Route wrappers re-export it as __shellBuild__: AppShell imports a route's
// bundle for in-app navigation only when it comes from its own build.
export { SHELL_BUILD };

// Centralized hydration helper so client entries don't duplicate the
// \`if (typeof document !== "undefined") { ... }\` boilerplate. Every page is
// hydrated inside AppShell (src/lib/web/app-shell.tsx), mirroring the server.
// StrictMode wraps the whole app (the only root): it renders no markup, so the
// server HTML still matches, and in a development bundle it double-invokes
// renders and effects to surface missing cleanups. Production React ignores it.
export function hydrateClient(Component: React.ComponentType<any>, props?: Record<string, unknown>, themePath = "") {
  if (typeof document === "undefined") return;
  const root = document.getElementById("root");
  // One hydration per root element, by any build: route bundles imported
  // later by the app shell (client-side navigation) only export their page,
  // and so does a bundle of a newer build, whose copy of this module has its
  // own state (src/lib/web/shell-build.ts).
  if (!root || !claimRoot(root)) return;
  hydrateRoot(
    root,
    React.createElement(
      React.StrictMode,
      null,
      React.createElement(AppShell, {
        themePath,
        Component,
        props,
        location: typeof window !== "undefined" ? window.location.pathname + window.location.search : "",
      }),
    ),
  );
}
`;

/** Source of the shared shell both the server and every client entry render. */
const APP_SHELL_REL = "src/lib/web/app-shell.tsx";
/** Build identity shared by the hydrate module and AppShell (one per build). */
const SHELL_BUILD_REL = "src/lib/web/shell-build.ts";

export function resolveHydrateClientSource(root = process.cwd()): string {
  const reactAbs = Bun.resolveSync("react", root + "/");
  const reactDomClientAbs = Bun.resolveSync("react-dom/client", root + "/");
  return HYDRATE_CLIENT_SOURCE
    .replace('from "react"', `from ${JSON.stringify(reactAbs)}`)
    .replace('from "react-dom/client"', `from ${JSON.stringify(reactDomClientAbs)}`)
    .replace('from "@app-shell"', `from ${JSON.stringify(resolve(root, APP_SHELL_REL))}`)
    .replace('from "@shell-build"', `from ${JSON.stringify(resolve(root, SHELL_BUILD_REL))}`);
}

/** Only graph routes reach Bun.build; generated roots are staged as real modules. */
export function planClientBuild(
  graph: ClientGraph,
  stagingRoot: string,
  root = process.cwd(),
): BuildPlanItem[] {
  const hydrateAbs = resolve(stagingRoot, HYDRATE_CLIENT_REL);
  return graph.routes.map((route) => {
    const wrapperRel = posix.relative(SRC_ROOT, route.rootEntry);
    const generated = route.entrySource === "generated";
    // A generated root is staged beside its wrapper, never AT the wrapper's
    // path: the wrapper (the entry, named after rootEntry so the URL is
    // __ClientRoot.js) imports it, and sharing the path made the wrapper import
    // itself - RootEntry undefined, nothing hydrated.
    const generatedRel = wrapperRel.replace(/\.tsx$/, ".module.tsx");
    const moduleAbs = generated ? resolve(stagingRoot, generatedRel) : resolve(root, route.rootEntry);
    const generatedSource = !generated
      ? undefined
      : route.serverTree
        ? buildServerTreeRootEntry(route.routeDir, route.clientModules ?? [], (file) => resolve(root, file)).generatedSource!
        : buildRootEntry(route.routeDir, route.boundaries, "generated", (file) => resolve(root, file)).generatedSource!;
    // Nested layouts wrap the root entry, outermost first, exactly as the
    // server wraps the page (src/runner/server.ts). The composed component is
    // also the module's default export, so client-side navigation (AppShell
    // importing this entry) gets the same tree.
    // Routes without layouts keep the plain RootEntry wrapper.
    const layouts = route.layouts ?? [];
    const page = layouts.length === 0 ? "RootEntry" : "__Page__";
    const layoutImports = layouts.length === 0
      ? ""
      : `import { createElement as __h__ } from ${JSON.stringify(Bun.resolveSync("react", root + "/"))};\n` +
        layouts.map((file, index) => `import __Layout${index}__ from ${JSON.stringify(resolve(root, file))};\n`).join("");
    const composed = layouts.length === 0
      ? ""
      : `const __Page__ = RootEntry && ((props: Record<string, unknown>) => ` +
        layouts.map((_, index) => `__h__(__Layout${index}__, null, `).join("") +
        `__h__(RootEntry, props)` + ")".repeat(layouts.length) + `);\n`;
    const wrapperSource = `import * as __client_mod__ from ${JSON.stringify(moduleAbs)};\n` +
      `import RootEntry from ${JSON.stringify(moduleAbs)};\n` +
      layoutImports +
      `import { hydrateClient } from ${JSON.stringify(hydrateAbs)};\n` +
      `export { SHELL_BUILD as __shellBuild__ } from ${JSON.stringify(hydrateAbs)};\n` +
      composed +
      `let __client_props__: Record<string, unknown> = {};\n` +
      `const __client_props_el__ = document.getElementById("__CLIENT_PROPS__");\n` +
      `if (__client_props_el__) {\n` +
      `  try {\n` +
      `    const __parsed__ = JSON.parse(__client_props_el__.textContent || "{}");\n` +
      `    if (__parsed__ && typeof __parsed__ === "object") __client_props__ = __parsed__;\n` +
      `  } catch {\n` +
      `    __client_props__ = {};\n` +
      `  }\n` +
      `}\n` +
      `if (__client_mod__.autoHydrate !== false && ${page}) {\n` +
      `  hydrateClient(${page}, __client_props__, ${JSON.stringify(route.routeDir)});\n` +
      `}\n` +
      `export default ${page};\n`;
    return {
      routeDir: route.routeDir,
      wrapperRel,
      wrapperSource,
      generated: generatedSource === undefined
        ? undefined
        : { rel: generatedRel, source: generatedSource },
    };
  });
}

if (import.meta.main) {
  const sources = readWebSources();
  const libSources = readLibSources();
  const graph = buildClientGraph(sources, libSources);

  for (const file of graph.orphanClientFiles) console.warn(`orphan client file: ${file}`);
  if (graph.hooksOutsideGraph.length > 0) {
    throw new Error(`hook-using files outside the client graph: ${graph.hooksOutsideGraph.join(", ")}`);
  }

  const stagingRoot = mkdtempSync(join(process.cwd(), ".build-client-"));
  // An exit hook, not try/finally: Bun.build throws on syntax errors, and every
  // failure path ends in process.exit, which skips finally blocks.
  process.on("exit", () => rmSync(stagingRoot, { recursive: true, force: true }));
  const plan = planClientBuild(graph, stagingRoot);
  writeFileSync(join(stagingRoot, HYDRATE_CLIENT_REL), resolveHydrateClientSource(process.cwd()));
  for (const item of plan) {
    const wrapperPath = join(stagingRoot, item.wrapperRel);
    mkdirSync(dirname(wrapperPath), { recursive: true });
    if (item.generated) {
      const generatedPath = join(stagingRoot, item.generated.rel);
      mkdirSync(dirname(generatedPath), { recursive: true });
      writeFileSync(generatedPath, item.generated.source);
    }
    writeFileSync(wrapperPath, item.wrapperSource);
  }

  const args = process.argv.slice(2);
  const known = new Set(["--dev", "--prod", "--metafile"]);
  const unknown = args.filter((arg) => !known.has(arg));
  if (unknown.length > 0) {
    console.error(`Unknown build-client arg(s): ${unknown.join(", ")}. Usage: bun tools/build-client.ts [--dev|--prod] [--metafile]`);
    process.exit(1);
  }
  const isDev = args.includes("--dev");
  const wantMetafile = args.includes("--metafile");
  process.env.NODE_ENV = isDev ? "development" : "production";

  const stagedOut = join(stagingRoot, ".out");
  const webSourcePlugin = createWebSourcePlugin({ graph, sources, transformImports: !isDev });
  const result = await Bun.build({
    entrypoints: plan.map((item) => join(stagingRoot, item.wrapperRel)),
    outdir: stagedOut,
    root: stagingRoot,
    target: "browser",
    splitting: true,
    treeShaking: true,
    minify: !isDev,
    sourcemap: isDev ? "linked" : "none",
    metafile: wantMetafile || !isDev,
    drop: isDev ? [] : ["console", "debugger"],
    define: {
      "process.env.NODE_ENV": JSON.stringify(isDev ? "development" : "production"),
    },
    naming: "[dir]/[name].[ext]",
    // Dev serves untransformed src, so keep the dev bundle untransformed too.
    plugins: [webSourcePlugin],
  });

  if (!result.success) {
    for (const m of result.logs) console.error(m);
    process.exit(1);
  }
  publishClientBuild(stagedOut, OUT_DIR, { keepMetafile: wantMetafile, keepPreloads: !isDev });

  const manifest = buildManifest(graph.routes);
  const versioned = versionManifest(manifest, (url) => {
    try {
      return readFileSync(join(OUT_DIR, url.slice("/dist/".length)));
    } catch {
      return null;
    }
  });
  await Bun.write(join(OUT_DIR, "client-manifest.json"), JSON.stringify(versioned, null, 2) + "\n");
  // Server-tree routes: the server's registries and the app-wide client index
  // (src/lib/server/server-tree-page.ts reads it; written for every build).
  await Bun.write(join(OUT_DIR, SERVER_TREE_MANIFEST), JSON.stringify(serverTreeManifest(graph, sources, libSources), null, 2) + "\n");
  // The dev bundle is untransformed (plugins: []), the production one is not.
  await Bun.write(join(OUT_DIR, CLIENT_BUILD_MARKER), JSON.stringify({ autoLazy: !isDev }) + "\n");
  if (!isDev && result.metafile) {
    const preloads = buildPreloadManifest(result.metafile, manifest);
    await Bun.write(join(OUT_DIR, "client-preloads.json"), JSON.stringify(preloads, null, 2) + "\n");
  }
  if (wantMetafile && result.metafile) {
    await Bun.write(join(OUT_DIR, "client-metafile.json"), JSON.stringify(result.metafile, null, 2) + "\n");
  }

  // Static JS gets gzip siblings; src/runner/static.ts selects them explicitly.
  for (const name of readdirSync(OUT_DIR, { recursive: true }) as string[]) {
    const rel = String(name).split(sep).join(posix.sep);
    if (!rel.endsWith(".js")) continue;
    const file = join(OUT_DIR, rel);
    writeCompressedVariants(file);
    rmSync(`${file}.br`, { force: true });
  }

  for (const dir of Object.keys(manifest).sort()) {
    console.log(dir, "->", manifest[dir].join(", "));
  }
  console.log(`built ${graph.routes.length} client roots (${isDev ? "dev" : "production"}) -> ${OUT_DIR}/client-manifest.json`);
}
