// Build browser client bundles for the web layer (Next.js App Router-like).
//
// Client boundaries come from the page import graph built by buildClientGraph().
// One root entry ships per client route: a single derived/declared boundary, or
// a generated __ClientRoot that renders multiple boundaries in SSR order.
// client-manifest.json maps route dir -> one entry script URL for server injection.
// (build-css.ts has its own manifest.json — never clobber it.)

import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { writeCompressedVariants } from "./compress-static";

const SRC_ROOT = "src/web";
const OUT_DIR = "public/dist";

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
  clientClosure: string[];
  directiveLeaves: string[];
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
  let rest = code.replace(/^#![^\n]*\n/, "");
  for (;;) {
    const at = rest.search(/\S/);
    if (at < 0) return false;
    rest = rest.slice(at);
    if (rest.startsWith("//")) {
      rest = rest.slice(rest.indexOf("\n") + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      if (end < 0) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    break;
  }
  return /^(['"])use client\1(\s*;)?\s*(\r?\n|$)/.test(rest);
}

/** Read the real src/web tree into the same shape tests use for fixtures. */
export function readWebSources(root = process.cwd()): SourceFiles {
  const sources: SourceFiles = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        sources[relative(root, abs).split(sep).join(posix.sep)] = readFileSync(abs, "utf8");
      }
    }
  };
  walk(join(root, SRC_ROOT));
  return sources;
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

function resolveSource(importer: string, specifier: string, sources: SourceFiles): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
    .find((candidate) => Object.hasOwn(sources, candidate));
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

/** One browser entry per route; multiple boundaries get a generated aggregator. */
export function buildRootEntry(
  routeDir: string,
  boundaries: string[],
  entrySource: EntrySource = "derived",
  resolveBoundary?: (file: string) => string,
): RootEntry {
  if (boundaries.length === 0) throw new Error(`no client boundaries for route ${routeDir}`);
  if (boundaries.length === 1) return { rootEntry: boundaries[0]!, entrySource };

  const rootEntry = posix.join(SRC_ROOT, routeDir, "__ClientRoot.tsx");
  const imports = boundaries.map((boundary, index) => {
    const specifier = resolveBoundary
      ? resolveBoundary(boundary)
      : (() => {
          const modulePath = posix.relative(posix.dirname(rootEntry), boundary.replace(/\.tsx?$/, ""));
          return modulePath.startsWith(".") ? modulePath : `./${modulePath}`;
        })();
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

function usesHooks(code: string): boolean {
  return /\buse[A-Z]\w*\s*[<(]/.test(code);
}

export function buildClientGraph(sources: SourceFiles): ClientGraph {
  const pages = Object.keys(sources).filter((file) => /(^|\/)page\.tsx$/.test(file)).sort();
  const routes: RouteClientNode[] = [];
  const serverOnlyPages: string[] = [];
  const clientFiles = Object.keys(sources)
    .filter((file) => /\.client\.tsx?$/.test(file))
    .sort();

  for (const pageFile of pages) {
    const dir = posix.dirname(pageFile);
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
    const clientClosure = importClosure(boundariesInfo.boundaries, sources);
    routes.push({
      routeDir,
      pageFile,
      boundaries: boundariesInfo.boundaries,
      rootEntry: root.rootEntry,
      entrySource: root.entrySource,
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

export const HYDRATE_CLIENT_REL = "__hydrate_client.ts";

export const HYDRATE_CLIENT_SOURCE = `import React from "react";
import { hydrateRoot } from "react-dom/client";

// One hydration per root element; page navigations can replace #root entirely.
const hydratedRoots = new WeakSet<object>();

// Centralized hydration helper so client entries don't duplicate the
// \`if (typeof document !== "undefined") { ... }\` boilerplate.
export function hydrateClient(Component: React.ComponentType<any>, props?: Record<string, unknown>) {
  if (typeof document === "undefined") return;
  const root = document.getElementById("root");
  if (!root || hydratedRoots.has(root)) return;
  hydrateRoot(root, React.createElement(Component, props));
  hydratedRoots.add(root);
}
`;

export function resolveHydrateClientSource(root = process.cwd()): string {
  const reactAbs = Bun.resolveSync("react", root + "/");
  const reactDomClientAbs = Bun.resolveSync("react-dom/client", root + "/");
  return HYDRATE_CLIENT_SOURCE
    .replace('from "react"', `from ${JSON.stringify(reactAbs)}`)
    .replace('from "react-dom/client"', `from ${JSON.stringify(reactDomClientAbs)}`);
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
    const moduleAbs = generated ? resolve(stagingRoot, wrapperRel) : resolve(root, route.rootEntry);
    const generatedSource = generated
      ? buildRootEntry(
          route.routeDir,
          route.boundaries,
          "generated",
          (file) => resolve(root, file),
        ).generatedSource!
      : undefined;
    const wrapperSource = `import * as __client_mod__ from ${JSON.stringify(moduleAbs)};\n` +
      `import RootEntry from ${JSON.stringify(moduleAbs)};\n` +
      `import { hydrateClient } from ${JSON.stringify(hydrateAbs)};\n` +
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
      `if (__client_mod__.autoHydrate !== false && RootEntry) {\n` +
      `  hydrateClient(RootEntry, __client_props__);\n` +
      `}\n` +
      `export default RootEntry;\n`;
    return {
      routeDir: route.routeDir,
      wrapperRel,
      wrapperSource,
      generated: generatedSource === undefined
        ? undefined
        : { rel: wrapperRel, source: generatedSource },
    };
  });
}

if (import.meta.main) {
  const sources = readWebSources();
  const graph = buildClientGraph(sources);

  for (const file of graph.orphanClientFiles) console.warn(`orphan client file: ${file}`);
  if (graph.hooksOutsideGraph.length > 0) {
    throw new Error(`hook-using files outside the client graph: ${graph.hooksOutsideGraph.join(", ")}`);
  }

  const stagingRoot = mkdtempSync(join(process.cwd(), ".build-client-"));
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

  // Clean stale client build artifacts (js/maps/chunks/metafile) but preserve CSS/manifest assets owned by build-css.ts.
  for (const name of readdirSync(OUT_DIR, { recursive: true }) as string[]) {
    const rel = String(name).split(sep).join(posix.sep);
    const isClientJs = /\.(?:js|js\.map)$/.test(rel);
    const isStaleJsCompression = /\.js\.(?:gz|br)$/.test(rel);
    const isStaleMetafile = rel === "client-metafile.json" && !wantMetafile;
    if (!isClientJs && !isStaleJsCompression && !isStaleMetafile) continue;
    if (rel === "client-manifest.json") continue;
    try { rmSync(join(OUT_DIR, rel), { force: true }); } catch {}
  }

  const LAZY_THRESHOLD = 10_000;
  const FALLBACK = `<p className="text-sm text-text-muted" role="status">Loading…</p>`;
  const autoLazyPlugin: Bun.BunPlugin = {
    name: "auto-lazy-heavy-components",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/ }, async (args) => {
        if (!String(args.path).includes("/src/web/")) return undefined;
        let code: string;
        try { code = await Bun.file(args.path).text(); } catch { return undefined; }
        const importerRel = relative(process.cwd(), args.path).split(sep).join(posix.sep);
        const heavy: { name: string; specifier: string }[] = [];
        const importRe = /import\s+(\w+)\s+from\s+["'](\.[^"']+)["'];/g;
        let m: RegExpExecArray | null;
        while ((m = importRe.exec(code)) !== null) {
          const name = m[1];
          const specifier = m[2];
          const target = resolveSource(importerRel, specifier, sources);
          if (target === undefined) continue;
          if ((sources[target] ?? "").length < LAZY_THRESHOLD) continue;
          heavy.push({ name, specifier });
        }
        if (heavy.length === 0) return undefined;
        let out = code;
        for (const h of heavy) {
          const esc = h.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const specEsc = h.specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          out = out.replace(new RegExp("import\\s+" + esc + "\\s+from\\s+['\"]" + specEsc + "['\"];?\\s*\\n?", "g"), "");
        }
        const hasLazy = /\blazy\b/.test(out);
        const hasSuspense = /\bSuspense\b/.test(out);
        if (!hasLazy || !hasSuspense) {
          const reactImportRe = /import\s+(React,\s*)?\{([^}]*)\}\s+from\s+["']react["'];/;
          const rm = out.match(reactImportRe);
          if (rm) {
            const names = (rm[2] || "").split(",").map((x) => x.trim()).filter(Boolean);
            if (!names.includes("lazy")) names.push("lazy");
            if (!names.includes("Suspense")) names.push("Suspense");
            out = out.replace(reactImportRe, (full) => full.replace(/\{[^}]*\}/, "{ " + names.join(", ") + " }"));
          } else if (/import\s+React\s+from\s+["']react["'];/.test(out)) {
            out = out.replace(
              /import\s+React\s+from\s+["']react["'];/,
              'import React, { lazy, Suspense } from "react";',
            );
          } else {
            out = 'import React, { lazy, Suspense } from "react";\n' + out;
          }
        }
        const consts = heavy.map((h) => 'const ' + h.name + ' = lazy(() => import(' + JSON.stringify(h.specifier) + '));').join("\n");
        out = out.replace(/(import[^;]*from\s+["']react["'];)/, "$1\n" + consts);
        for (const h of heavy) {
          const n = h.name;
          out = out.replace(new RegExp("<" + n + "\\b([^>]*?)\\/>", "g"), "<Suspense fallback={" + FALLBACK + "}><" + n + "$1/></Suspense>");
          out = out.replace(new RegExp("<" + n + "\\b([^>]*)>([\\s\\S]*?)</" + n + ">", "g"), "<Suspense fallback={" + FALLBACK + "}><" + n + "$1>$2</" + n + "></Suspense>");
        }

        return { contents: out, loader: "tsx" };
      });
    },
  };
  const result = await Bun.build({
    entrypoints: plan.map((item) => join(stagingRoot, item.wrapperRel)),
    outdir: OUT_DIR,
    root: stagingRoot,
    target: "browser",
    splitting: true,
    treeShaking: true,
    minify: !isDev,
    sourcemap: isDev ? "linked" : "none",
    metafile: wantMetafile,
    drop: isDev ? [] : ["console", "debugger"],
    define: {
      "process.env.NODE_ENV": JSON.stringify(isDev ? "development" : "production"),
    },
    naming: "[dir]/[name].[ext]",
    plugins: [autoLazyPlugin],
  });

  if (!result.success) {
    for (const m of result.logs) console.error(m);
    try { rmSync(stagingRoot, { recursive: true, force: true }); } catch {}
    process.exit(1);
  }

  const manifest = buildManifest(graph.routes);
  await Bun.write(join(OUT_DIR, "client-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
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
  try { rmSync(stagingRoot, { recursive: true, force: true }); } catch {}
  console.log(`built ${graph.routes.length} client roots (${isDev ? "dev" : "production"}) -> ${OUT_DIR}/client-manifest.json`);
}
