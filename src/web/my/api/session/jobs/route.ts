import { listJobs } from "../../../../../lib/pty";
import { resolveProject } from "../../../../../lib/project-run";

/** PTY job kinds that run an agent session (spawnSession sets them). */
const SESSION_JOB_KINDS = new Set(["session", "session-resume"]);

export interface SessionJobsDeps {
  listJobs: () => Promise<Array<{ jobId: string; cwd?: string; kind?: string; startedAt: number; live: boolean }>>;
  resolveProject: typeof resolveProject;
}

const defaultDeps: SessionJobsDeps = { listJobs, resolveProject };

// Polled while Create waits: a cached list would hide the job being started.
const NO_STORE = { "Cache-Control": "no-store" };

function jobsError(error: string, status: number): Response {
  return Response.json({ success: false, error }, { status, headers: NO_STORE });
}

/**
 * GET /my/api/session/jobs?project=<target> — the agent-session PTY jobs of a
 * project, newest first. The create page snapshots this before Create and
 * polls it while Create waits, so the job that is not in the snapshot is the
 * one being started.
 */
export async function listSessionJobs(request: Request, deps: SessionJobsDeps = defaultDeps): Promise<Response> {
  const project = String(new URL(request.url).searchParams.get("project") ?? "").trim();
  if (!project) return jobsError("missing project", 400);
  try {
    const resolved = await deps.resolveProject(project);
    if (!resolved.ok) return jobsError(resolved.message || "project not found", 404);
    const cwd = resolved.proj.cwd;
    const jobs = (await deps.listJobs())
      .filter((job) => job.cwd === cwd && SESSION_JOB_KINDS.has(job.kind ?? ""))
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((job) => ({ jobId: job.jobId, startedAt: job.startedAt, live: job.live }));
    return Response.json({ success: true, jobs }, { headers: NO_STORE });
  } catch (err) {
    console.error("session jobs list failed", err);
    return jobsError("failed to list session jobs", 500);
  }
}

export async function GET(request: Request): Promise<Response> {
  return listSessionJobs(request);
}
