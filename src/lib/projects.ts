import { basename, join } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { projectsDir, readTranscriptCwd } from "./sessions";
import { resolvePath } from "./state-paths";

/** One project directory under ~/.claude/projects. */
export interface ProjectInfo {
  /** Encoded directory name Claude Code uses for the workspace. */
  dir: string;
  /** Workspace path recorded by the transcripts, or the directory name when unknown. */
  cwd: string;
  /** Number of session transcripts in the project. */
  sessions: number;
  /** Newest transcript's mtime, in milliseconds since the epoch. */
  updatedAt: number;
  /** Active schedule entries targeting this workspace, when counted. */
  scheduleCount?: number;
}

/** Workspace paths compare without a trailing slash ("/w/app/" === "/w/app"). */
export function normalizeProjectPath(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  return trimmed === "" ? value : trimmed;
}

/** Group active schedule entries by project path in one pass. */
export function countSchedulesByProject(
  entries: Iterable<{ project: string; deletedAt?: string | null }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.deletedAt) continue;
    const key = normalizeProjectPath(entry.project);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function countForProject(project: ProjectInfo, counts: Map<string, number>): number {
  const cwd = normalizeProjectPath(project.cwd);
  const dir = normalizeProjectPath(project.dir);
  const byCwd = counts.get(cwd) ?? 0;
  // readProjects falls back to cwd = dir when no transcript names a workspace;
  // the same key must not be counted twice.
  return dir === cwd ? byCwd : byCwd + (counts.get(dir) ?? 0);
}

/**
 * Attach schedule counts to projects. The canonical key is the real workspace
 * path (cwd); entries stored earlier with the encoded Claude directory name
 * (`dir`, e.g. "-Volumes-GoldenSnake-git-use-stock") are matched as a fallback
 * so they still count during the transition. The encoded form is only ever
 * compared, never displayed.
 */
export function withScheduleCounts(
  projects: ProjectInfo[],
  counts: Map<string, number>,
): ProjectInfo[] {
  return projects.map((project) => ({
    ...project,
    scheduleCount: countForProject(project, counts),
  }));
}

/** Every project holding at least one transcript, newest activity first. */
export async function readProjects(): Promise<ProjectInfo[]> {
  let dirs: string[];
  try {
    dirs = await readdir(projectsDir());
  } catch {
    return [];
  }

  const projects: ProjectInfo[] = [];
  for (const dir of dirs) {
    const path = join(projectsDir(), dir);
    let files: string[];
    try {
      files = (await readdir(path)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    if (files.length === 0) continue;

    // The newest transcript names the workspace; it is the one most likely to
    // still exist after a rename, so prefer it over the encoded directory name.
    let updatedAt = 0;
    let newest: string | undefined;
    for (const file of files) {
      try {
        const st = await stat(join(path, file));
        if (st.mtimeMs > updatedAt) {
          updatedAt = st.mtimeMs;
          newest = join(path, file);
        }
      } catch {
        // Skip an unreadable transcript; the readable ones still count.
      }
    }

    const cwd = (newest ? await readTranscriptCwd(newest) : undefined) ?? dir;
    projects.push({ dir, cwd, sessions: files.length, updatedAt });
  }

  return projects.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * REASON: Several records can name one workspace after a rename or re-encode, and they must not look ambiguous.
 * Their session counts add up, and the newest activity is kept.
 */
function mergeByCwd(projects: ProjectInfo[]): ProjectInfo[] {
  const byCwd = new Map<string, ProjectInfo>();
  for (const p of projects) {
    const prev = byCwd.get(p.cwd);
    if (!prev) byCwd.set(p.cwd, { ...p });
    else byCwd.set(p.cwd, {
      ...prev,
      sessions: prev.sessions + p.sessions,
      updatedAt: Math.max(prev.updatedAt, p.updatedAt),
      // REASON: Every record counts the shared cwd key, so a sum would double it;
      // max is exact unless a legacy entry is keyed by the second dir.
      scheduleCount: Math.max(prev.scheduleCount ?? 0, p.scheduleCount ?? 0),
    });
  }
  return [...byCwd.values()];
}

/**
 * INFO: The first rule that matches wins: exact path, dir or basename; then workspace-path suffix; then the path
 * that the target resolves to, such as `~/work/app` or `../app`.
 */
export function findProject(projects: ProjectInfo[], target: string): ProjectInfo[] {
  const exact = projects.filter(
    (p) => p.cwd === target || p.dir === target || basename(p.cwd) === target,
  );
  if (exact.length > 0) return mergeByCwd(exact);
  const bySuffix = projects.filter((p) => p.cwd.endsWith(`/${target}`));
  if (bySuffix.length > 0) return bySuffix;
  const path = resolvePath(target);
  return mergeByCwd(projects.filter((p) => p.cwd === path));
}

/** Candidate projects rendered for an "ambiguous target" error. */
export function describeProjects(projects: ProjectInfo[]): string {
  return projects
    .map(
      (p) =>
        `  ${p.cwd}  (${p.sessions} session${p.sessions === 1 ? "" : "s"})`,
    )
    .join("\n");
}
