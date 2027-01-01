/**
 * Small Swift helpers (window list, OCR) compiled with swiftc on first use and
 * cached under ~/.use-code-cli/bin by source hash. Invariant: a file at the
 * cached path is always a complete build - swiftc links to a temp name that is
 * renamed into place only after it succeeds, because a killed or failed link
 * leaves a partial file that `exists()` would otherwise trust forever.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCaptured, type CapturedRun } from "./desktop-capture";
import { SWIFTC_BIN } from "../config/macos-bins";
import { isCompiled } from "./app-root";
import { useCodeCliDir } from "./state-paths";

export interface SwiftHelperDeps {
  /** ~/.use-code-cli (tests: a temp dir). */
  stateDir: () => string;
  /** INFO: The folder with the helpers built into the Mac app, when this process runs from it. */
  bundledDir?: () => string | undefined;
  exists: (path: string) => boolean;
  mkdir: (path: string) => void;
  write: (path: string, text: string) => void;
  rename: (from: string, to: string) => void;
  run: (cmd: string[]) => Promise<CapturedRun>;
}

export const defaultSwiftHelperDeps: SwiftHelperDeps = {
  stateDir: useCodeCliDir,
  bundledDir: () => (isCompiled() ? join(dirname(process.execPath), "..", "Helpers") : undefined),
  exists: existsSync,
  mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
  write: (path, text) => writeFileSync(path, text),
  rename: renameSync,
  run: runCaptured,
};

export interface SwiftHelperSpec {
  /** Binary name prefix, e.g. "see-windows". */
  name: string;
  /** File name -> Swift source, compiled together in this order. */
  sources: Record<string, string>;
  /** Shown when swiftc itself is missing. */
  swiftcMissing: string;
  /** Prefix for a compile error's first line. */
  buildFailed: string;
}

export type HelperBuild = { ok: true; path: string } | { ok: false; error: string };

/** Changes whenever any source changes; sources are hashed in order. */
export function helperHash(sources: string[]): string {
  const hash = createHash("sha256");
  for (const source of sources) hash.update(source);
  return hash.digest("hex").slice(0, 12);
}

const building = new Map<string, Promise<HelperBuild>>();

/** The compiled helper's path, compiling it once (per source hash) when missing. */
export function ensureSwiftHelper(spec: SwiftHelperSpec, deps: SwiftHelperDeps): Promise<HelperBuild> {
  const hash = helperHash(Object.values(spec.sources));
  // REASON: The name holds the source hash, so a helper from another version of the source is never used.
  const bundledDir = deps.bundledDir?.();
  const bundled = bundledDir && join(bundledDir, `${spec.name}-${hash}`);
  if (bundled && deps.exists(bundled)) return Promise.resolve({ ok: true, path: bundled });
  const binDir = join(deps.stateDir(), "bin");
  const bin = join(binDir, `${spec.name}-${hash}`);
  if (deps.exists(bin)) return Promise.resolve({ ok: true, path: bin });
  // One compile per binary at a time; a failed one is retried on the next call.
  let pending = building.get(bin);
  if (!pending) {
    pending = compile(spec, deps, join(binDir, `${spec.name}-${hash}-src`), bin).finally(() => building.delete(bin));
    building.set(bin, pending);
  }
  return pending;
}

async function compile(spec: SwiftHelperSpec, deps: SwiftHelperDeps, srcDir: string, bin: string): Promise<HelperBuild> {
  deps.mkdir(srcDir);
  const files = Object.entries(spec.sources).map(([file, text]) => {
    const path = join(srcDir, file);
    deps.write(path, text);
    return path;
  });
  const partial = `${bin}.partial-${process.pid}`;
  const r = await deps.run([SWIFTC_BIN, "-O", "-o", partial, ...files]);
  if (r.exitCode === 0 && deps.exists(partial)) {
    try {
      deps.rename(partial, bin);
      return { ok: true, path: bin };
    } catch (e) {
      return { ok: false, error: `${spec.buildFailed}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const why = r.stderr.split("\n").find((l) => l.trim()) ?? `swiftc exit ${r.exitCode}`;
  const missing = r.exitCode === -1 || /not found|no such file|xcrun: error/i.test(why);
  return { ok: false, error: missing ? spec.swiftcMissing : `${spec.buildFailed}: ${why.trim()}` };
}
