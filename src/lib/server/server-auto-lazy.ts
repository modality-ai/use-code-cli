import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Keep SSR in step with the browser bundle's auto-lazy transform.
 *
 * The production client bundle rewrites heavy client imports (> LAZY_THRESHOLD,
 * e.g. SessionView -> ChatInput.client) into `lazy()` + `<Suspense>`
 * (tools/auto-lazy.ts via the build-client plugin). `build:server` applies the
 * same transform to dist/, but `bun start` / `bun run dev` serve src/
 * untransformed: the server HTML then has no Suspense boundary where the
 * client tree has one, and hydration fails with React #418.
 *
 * This registers a Bun runtime plugin that applies the very same transform to
 * client-closure .tsx files under src/web, but only while the built bundle is
 * a transformed one (public/dist/client-build.json, written by build-client).
 * The dev bundle is untransformed, so dev SSR stays untransformed too.
 */

const MODULE_DIR = import.meta.dir;
/** Running from a source checkout (src/lib/server), not from the dist/ build. */
const FROM_SRC = MODULE_DIR.endsWith(`${sep}src${sep}lib${sep}server`);
const REPO_ROOT = join(MODULE_DIR, "..", "..", "..");
const WEB_DIR = join(REPO_ROOT, "src", "web");
const DIST_DIR = join(REPO_ROOT, "public", "dist");

export function clientBundleIsAutoLazy(distDir = DIST_DIR): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(distDir, "client-build.json"), "utf8"));
    if (typeof marker?.autoLazy === "boolean") return marker.autoLazy;
  } catch {
    // No marker (bundle built before the marker existed, or mid-build).
  }
  // Fallback for older production builds: only they write client-preloads.json.
  return existsSync(join(distDir, "client-preloads.json"));
}

type Transform = (code: string, absPath: string) => string | undefined;

let transformPromise: Promise<Transform> | null = null;

/** Lazily load the shared transform + client graph from the repo's tools/. */
function loadTransform(root = REPO_ROOT): Promise<Transform> {
  transformPromise ??= (async () => {
    // Computed paths: tools/ lives outside src/ (not part of the server build);
    // this only ever runs from a source checkout, where tools/ exists.
    const autoLazy = await import(join(root, "tools", "auto-lazy.ts"));
    const buildClient = await import(join(root, "tools", "build-client.ts"));
    const sources: Record<string, string> = buildClient.readWebSources(root);
    // Same scope as build-server: only files the browser bundle contains.
    const closure = new Set<string>(
      // src/lib too, as build-client reads it: the same pages are server-tree routes.
      buildClient.buildClientGraph(sources, buildClient.readLibSources(root)).routes.flatMap((r: { clientClosure: string[] }) => r.clientClosure),
    );
    return (code: string, absPath: string) => {
      const rel = absPath.slice(root.length + 1).split(sep).join("/");
      if (!closure.has(rel)) return undefined;
      return autoLazy.applyAutoLazy(code, rel, sources);
    };
  })().catch((error) => {
    // Never cache a failed load: every later page load would fail with it.
    transformPromise = null;
    throw error;
  });
  return transformPromise;
}

const REGISTERED = Symbol.for("use-code-cli.server-auto-lazy");

interface ServerAutoLazyOptions {
  /** Override the bundle-mode check (tests). Default: read client-build.json per load. */
  enabled?: boolean | (() => boolean);
  /** Register even when not running from src/ (tests run from src anyway). */
  force?: boolean;
}

/**
 * Register once per process (bun --hot re-runs server.ts). Must run before
 * page modules are imported; pages are imported per request, so calling this
 * in start() is early enough.
 */
export function registerServerAutoLazy(options: ServerAutoLazyOptions = {}): boolean {
  if (!FROM_SRC && !options.force) return false; // dist/ is pre-transformed
  const g = globalThis as Record<symbol, unknown>;
  if (g[REGISTERED]) return true;
  g[REGISTERED] = true;
  const enabled =
    typeof options.enabled === "function"
      ? options.enabled
      : typeof options.enabled === "boolean"
        ? () => options.enabled as boolean
        : () => clientBundleIsAutoLazy();
  const escaped = WEB_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  Bun.plugin({
    name: "server-auto-lazy",
    setup(build) {
      build.onLoad({ filter: new RegExp(`^${escaped}/.*\\.tsx$`) }, async (args) => {
        const code = await Bun.file(args.path).text();
        // Decided per module load: modules are cached after their first load,
        // and dev.ts starts the server while the client build is still running.
        if (!enabled()) return { contents: code, loader: "tsx" };
        const transform = await loadTransform();
        return { contents: transform(code, args.path) ?? code, loader: "tsx" };
      });
    },
  });
  return true;
}
