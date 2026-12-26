/**
 * S6: no test file may leave process.env changed for the files after it.
 *
 * Every test file runs in ONE bun process, so a file that sets HOME (or
 * USE_CODE_CLI_*, GLOBAL_AGENT_BIN, TZ, PATH, …) and never restores it changes
 * the environment of every file that runs after it, and those files then
 * fail for no reason of their own. push-subscription-store.test.ts did exactly that: its
 * HOME leaked and the stop-log test, two dozen files later, failed.
 *
 * The guard (wired in tools/test-preload.ts) snapshots the whole environment
 * once, before the first test file loads. At every file boundary it compares
 * the environment against that snapshot. When something changed, it:
 *   1. RESTORES the snapshot right away, so later files run in the environment
 *      they expect and the failures they report are their own; and
 *   2. records the leak, then FAILS the run at the end: one "(fail)" naming each
 *      leaking file and its keys, so the leak is fixed, not just hidden.
 *
 * Boundaries: Bun has no per-file hook for a preload (its beforeAll/afterAll
 * there run once for the whole run). A bun plugin's onResolve does fire for
 * each test file just before it loads, after the previous file's afterAll,
 * and before the new file's top-level code. So a write in a file's top-level
 * code is blamed on that file, not on the file before it. Nothing is returned
 * from it, so module loading is unchanged.
 */

type EnvSnapshot = Record<string, string | undefined>;

interface EnvChange {
  key: string;
  before: string | undefined;
  after: string | undefined;
}

interface EnvLeak {
  file: string;
  changes: EnvChange[];
}

/**
 * Keys the guard does not watch:
 * - TUNNEL_HOST_NAME / TUNNEL_TRANSPORT_PROTOCOL: the preload itself deletes
 *   them before every test (Bun can reload .env after the preload ran).
 * - NODE_ENV: bun test sets it to "test" after the preload runs.
 */
const UNWATCHED = new Set(["TUNNEL_HOST_NAME", "TUNNEL_TRANSPORT_PROTOCOL", "NODE_ENV"]);

export function snapshotEnv(env: NodeJS.ProcessEnv = process.env): EnvSnapshot {
  const snap: EnvSnapshot = {};
  for (const key of Object.keys(env)) if (!UNWATCHED.has(key)) snap[key] = env[key];
  return snap;
}

/** What differs between the snapshot and the environment now (added, changed or deleted keys). */
export function diffEnv(snap: EnvSnapshot, env: NodeJS.ProcessEnv = process.env): EnvChange[] {
  const changes: EnvChange[] = [];
  const keys = new Set([...Object.keys(snap), ...Object.keys(env)]);
  for (const key of [...keys].sort()) {
    if (UNWATCHED.has(key)) continue;
    const before = snap[key];
    const after = env[key];
    if (before !== after) changes.push({ key, before, after });
  }
  return changes;
}

/** Puts the environment back to the snapshot (only the watched keys). */
export function restoreEnv(snap: EnvSnapshot, env: NodeJS.ProcessEnv = process.env): void {
  for (const { key, before } of diffEnv(snap, env)) {
    if (before === undefined) delete env[key];
    else env[key] = before;
  }
}

const show = (v: string | undefined) => (v === undefined ? "(unset)" : JSON.stringify(v.length > 120 ? v.slice(0, 117) + "..." : v));

export function formatLeaks(leaks: EnvLeak[], root = ""): string {
  const rel = (f: string) => (root && f.startsWith(root + "/") ? f.slice(root.length + 1) : f);
  const lines = [
    `process.env leaked out of ${leaks.length} test file(s). The guard restored it before the next file; fix the file: restore what it sets in afterEach/afterAll.`,
  ];
  for (const leak of leaks) {
    lines.push(`  ${rel(leak.file)}`);
    for (const c of leak.changes) lines.push(`    ${c.key}: ${show(c.before)} -> ${show(c.after)}`);
  }
  return lines.join("\n");
}

/**
 * The boundary bookkeeping. `enter(file)` is called as each test file is about
 * to load, and `finish()` after the last one. Each returns the leak, if any,
 * that the previous file left (already restored).
 */
export function createEnvGuard(env: NodeJS.ProcessEnv = process.env) {
  let snap: EnvSnapshot | null = null;
  let current: string | null = null;
  const leaks: EnvLeak[] = [];
  const check = (): EnvLeak | null => {
    if (!snap || !current) return null;
    const changes = diffEnv(snap, env);
    if (changes.length === 0) return null;
    restoreEnv(snap, env);
    const leak = { file: current, changes };
    leaks.push(leak);
    return leak;
  };
  return {
    leaks,
    enter(file: string): EnvLeak | null {
      if (file === current) return null;
      const leak = check();
      if (!snap) snap = snapshotEnv(env);
      current = file;
      return leak;
    },
    finish(): EnvLeak | null {
      return check();
    },
  };
}
