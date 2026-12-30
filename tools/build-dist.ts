/**
 * Builds dist/ (types, server tree, CLI bundle) into a staging dir and swaps
 * it in only when every step succeeded.
 *
 * Before: `bun run build` emptied dist/ (`clean`) and then built into it, so
 * one failing step (a type error, say) left dist/ empty, and the installed
 * `use-code-cli` (~/.bun/bin/use-code-cli -> dist/runner/cli.js) was gone for
 * every session until someone rebuilt. Now a failed build leaves the previous
 * dist/ exactly as it was.
 *
 * The staging dir is a hidden sibling of dist/ (same file system, so the swap
 * is two renames, and hidden so `bun test` never scans it). It is unique per
 * run, so builds in parallel never share one: the last one to finish wins.
 */
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface BuildStep {
  name: string;
  /** Runs the step into `stage`; resolves the exit code (0 = success). */
  run: (stage: string) => Promise<number>;
}

export interface DistFs {
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
  exists: (path: string) => boolean;
}

const realFs: DistFs = {
  rename: (from, to) => renameSync(from, to),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  exists: (path) => existsSync(path),
};

/**
 * Puts `stage` in place of `dist`. The old dist/ is moved aside first and
 * deleted only after the new one is in; if the second rename fails, the old
 * one is moved back, so dist/ is never left missing.
 */
export function swapIn(stage: string, dist: string, fs: DistFs = realFs): void {
  const old = join(dist, "..", `.dist-old-${process.pid}-${Date.now()}`);
  const hadDist = fs.exists(dist);
  if (hadDist) fs.rename(dist, old);
  try {
    fs.rename(stage, dist);
  } catch (err) {
    if (hadDist) fs.rename(old, dist);
    throw err;
  }
  if (hadDist) fs.remove(old);
}

/** mkdtemp makes a 0700 dir, and the swap would leave dist/ readable by its owner only. */
function newStage(root: string): string {
  const stage = mkdtempSync(join(root, ".build-dist-"));
  chmodSync(stage, 0o755);
  return stage;
}

type BuildDistResult = { ok: true } | { ok: false; step: string; code: number };

/** Runs `steps` in order into a fresh staging dir; swaps it in only if all succeed. */
export async function buildDist(
  root: string,
  steps: BuildStep[],
  fs: DistFs = realFs,
  makeStage: (root: string) => string = newStage,
): Promise<BuildDistResult> {
  const stage = makeStage(root);
  try {
    for (const step of steps) {
      const code = await step.run(stage);
      if (code !== 0) return { ok: false, step: step.name, code };
    }
    swapIn(stage, join(root, "dist"), fs);
    return { ok: true };
  } finally {
    // Gone after a swap; a failed build's partial output is dropped.
    if (fs.exists(stage)) fs.remove(stage);
  }
}

async function exec(cmd: string[], cwd: string, env: Record<string, string | undefined> = process.env): Promise<number> {
  const proc = Bun.spawn(cmd, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  return proc.exited;
}

/** The real steps: what build:types, build:server and build:cli did, aimed at the staging dir. */
export function distSteps(root: string): BuildStep[] {
  return [
    {
      name: "build:types",
      run: (stage) => exec([process.execPath, "tsc", "-p", "./", "--outDir", stage, "--declarationDir", join(stage, "types")], root),
    },
    {
      name: "build:server",
      run: (stage) => exec([process.execPath, "tools/build-server.ts"], root, { ...process.env, BUILD_DIST_DIR: stage }),
    },
    {
      name: "build:cli",
      run: async (stage) => {
        const code = await exec(
          [process.execPath, "build", "./src/runner/cli.ts", "./src/index.ts", "--target=bun", "--outdir", stage, "--root=./src", "--external", "@modality-counter/core"],
          root,
        );
        if (code !== 0) return code;
        for (const bin of ["index.js", "runner/cli.js"]) chmodSync(join(stage, bin), 0o755);
        return 0;
      },
    },
  ];
}

if (import.meta.main) {
  const root = process.cwd();
  const result = await buildDist(root, distSteps(root));
  if (!result.ok) {
    console.error(`build: ${result.step} failed (exit ${result.code}); dist/ was left as it was.`);
    process.exitCode = result.code || 1;
  }
}
