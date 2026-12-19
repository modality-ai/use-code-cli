import { encodeProjectDir, type SessionInfo } from "./sessions";

export function sameProject(s: SessionInfo, projectCwd: string, projectDir: string): boolean {
  const candidates = [s.cwd, s.latestCwd];
  for (const p of candidates) {
    if (!p) continue;
    if (p === projectCwd) return true;
    if (p === projectDir) return true;
    try {
      if (encodeProjectDir(p) === projectDir) return true;
    } catch {
      // A malformed session cwd cannot be encoded; skip that candidate.
    }
  }
  return false;
}

/**
 * The name a blank --name gets: `<project basename>-<MMDD-HHmm>` in local time,
 * with `-2`, `-3`… appended while the name is already taken, so a blank name
 * never reuses an old session. Pure (the clock is a parameter) so it is
 * unit-testable with a fixed date; tests run in UTC.
 */
export function defaultSessionName(cwd: string, now: Date, taken: Iterable<string> = []): string {
  const base = String(cwd || "").replace(/\/+$/, "").split(/[\\/]/).pop() || "session";
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const stem = `${base}-${mm}${dd}-${hh}${mi}`;
  const used = new Set(taken);
  if (!used.has(stem)) return stem;
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

