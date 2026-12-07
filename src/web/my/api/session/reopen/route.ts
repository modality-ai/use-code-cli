import { readSessions, findSessionsFuzzy } from "../../../../../lib/sessions";
import { readJsonBody } from "../../../../../lib/web/request";
import { pickBestSession } from "../../../session/[name]/session-data";
import { aiTool } from "../../../../../scripts/index";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReopenDeps {
  readSessions: typeof readSessions;
  findSessionsFuzzy: typeof findSessionsFuzzy;
  pickBestSession: typeof pickBestSession;
  execute: (args: Record<string, unknown>) => Promise<{ success?: boolean; message?: string; data?: { sessionId?: string; name?: string; pid?: number; statusCode?: number } }>;
}

const defaultDeps: ReopenDeps = {
  readSessions,
  findSessionsFuzzy,
  pickBestSession,
  execute: (args) => aiTool.execute(args),
};

/**
 * Best session record for a project: live ones first, then all. Shared by the
 * pre-create check and the post-create status read so both see the same thing.
 */
async function resolveSession(
  deps: ReopenDeps,
  project: string,
): Promise<{ status?: string | null; online?: boolean } | null> {
  let all = await deps.readSessions(false);
  let matches = deps.findSessionsFuzzy(all, project);
  if (matches.length === 0) {
    all = await deps.readSessions(true);
    matches = deps.findSessionsFuzzy(all, project);
  }
  if (matches.length === 0) return null;
  return deps.pickBestSession(matches) ?? null;
}

function validate(body: unknown): { name: string; id: string; project: string } | Response {
  const fields = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const name = String(fields.name || "").trim();
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });
  const id = String(fields.id || "").trim();
  if (!id) return Response.json({ success: false, error: "missing session id" }, { status: 400 });
  if (!UUID_RE.test(id)) return Response.json({ success: false, error: "session id must be a valid UUID" }, { status: 400 });
  const project = String(fields.project || "").trim();
  if (!project) return Response.json({ success: false, error: "missing project" }, { status: 400 });
  return { name, id, project };
}

/** Reopen a session (session-create with its project, name and id). */
export async function reopenSession(request: Request, deps: ReopenDeps = defaultDeps): Promise<Response> {
  const parsed = validate(await readJsonBody(request));
  if (parsed instanceof Response) return parsed;
  const { name, id, project } = parsed;

  // The project must resolve to a known session workspace.
  const s = await resolveSession(deps, project);
  if (!s) return Response.json({ success: false, error: "project not found" }, { status: 404 });

  let result: Awaited<ReturnType<ReopenDeps["execute"]>>;
  try {
    result = await deps.execute({ command: "session-create", project, name, id, json: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
  if (!result?.success) {
    const message = result?.message || "reopen failed";
    const status = result?.data?.statusCode ?? 500;
    const safe = [400, 404, 409, 500].includes(status) ? status : 500;
    return Response.json({ success: false, error: message }, { status: safe });
  }

  const data = result.data ?? {};
  // Resolve the session again and report what it actually is. Never claim a
  // status without evidence: if it cannot be determined, omit it.
  const live = await resolveSession(deps, project);
  const body: {
    success: true;
    sessionId: string;
    name: string;
    pid?: number;
    status?: string;
    online?: boolean;
  } = {
    success: true,
    sessionId: data.sessionId ?? id,
    name: data.name ?? name,
  };
  if (data.pid !== undefined) body.pid = data.pid;
  if (live?.status) body.status = live.status;
  if (typeof live?.online === "boolean") body.online = live.online;
  return Response.json(body);
}

export async function POST(request: Request): Promise<Response> {
  return reopenSession(request);
}
