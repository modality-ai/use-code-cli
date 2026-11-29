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

