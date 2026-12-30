// Transpile the server tree with the same auto-lazy transform used by the
// browser bundle. Bun plugins do not run with noBundle builds, so the transform
// is applied to a staged copy of src/ before the CLI transpiles it.

import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { applyAutoLazy } from "./auto-lazy";
import { buildClientGraph, readLibSources, readWebSources } from "./build-client";

const SRC_DIR = "src";

export function collectEntrypoints(dir: string): string[] {
  const entries: string[] = [];
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const rel = String(name).split(sep).join("/");
    if (/(?:^|\/)__tests__(?:\/|$)/.test(rel)) continue;
    // runner/cli.ts is bundled by build:cli (with the executable shebang).
    // Server-only builds must not overwrite that bundle with a no-bundle stub.
    if (rel === "runner/cli.ts") continue;
    if (!/\.tsx?$/.test(rel) || rel.endsWith(".d.ts")) continue;
    entries.push(join(dir, rel));
  }
  return entries;
}

/** Copy src/ to a staging dir and apply the client transform to web .tsx files. */
export function stageServerSources(root = process.cwd()): { stagingRoot: string; parent: string } {
  const parent = mkdtempSync(join(root, ".build-server-"));
  const stagingRoot = join(parent, SRC_DIR);
  cpSync(join(root, SRC_DIR), stagingRoot, {
    recursive: true,
    filter: (source) => !source.split(sep).includes("__tests__"),
  });

  const sources = readWebSources(root);
  // src/lib too, as build-client reads it: the same pages are server-tree routes.
  const clientFiles = new Set(buildClientGraph(sources, readLibSources(root)).routes.flatMap((route) => route.clientClosure));
  for (const rel of clientFiles) {
    if (!rel.endsWith(".tsx")) continue;
    const code = sources[rel];
    if (code === undefined) continue;
    const transformed = applyAutoLazy(code, rel, sources);
    if (transformed === undefined) continue;
    writeFileSync(join(stagingRoot, rel.slice(SRC_DIR.length + 1)), transformed);
  }
  return { stagingRoot, parent };
}

if (import.meta.main) {
  const root = process.cwd();
  const { stagingRoot, parent } = stageServerSources(root);
  try {
    // Bun.build has no noBundle option; the CLI flag keeps the old per-file layout.
    const proc = Bun.spawn(
      [
        process.execPath,
        "build",
        ...collectEntrypoints(stagingRoot),
        "--target=bun",
        "--outdir",
        // tools/build-dist.ts builds into a staging dir and swaps it in on success.
        process.env.BUILD_DIST_DIR || join(root, "dist"),
        "--root",
        stagingRoot,
        "--no-bundle",
        "--external",
        "@modality-counter/core",
      ],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"] },
    );
    const code = await proc.exited;
    if (code !== 0) process.exitCode = code;
  } finally {
    try { rmSync(parent, { recursive: true, force: true }); } catch {}
  }
}
