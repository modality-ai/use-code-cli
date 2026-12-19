import { readSessions } from "../../../../../lib/sessions";
import { readJsonBody } from "../../../../../lib/web/request";
import { resolveProject } from "../../../../../lib/project-run";
import { looksLikeAgentBin } from "../../../../../lib/agent-command";
import { aiTool } from "../../../../../scripts/index";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ReopenExecuteResult = {
  success?: boolean;
  message?: string;
  data?: { sessionId?: string; name?: string; pid?: number; statusCode?: number; logPath?: string; online?: boolean };
};

export interface ReopenDeps {
  readSessions: typeof readSessions;
  resolveProject: typeof resolveProject;
  execute: (args: Record<string, unknown>) => Promise<ReopenExecuteResult>;
}

const defaultDeps: ReopenDeps = {
  readSessions,
  resolveProject,
  execute: (args) => aiTool.execute(args),
};

interface ReopenInput {
  name?: string;
  id?: string;
  project: string;
  agentBin?: string;
  args?: string;
}

function validate(body: unknown): ReopenInput | Response {
  const fields = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  // name and id are optional: session-create defaults the name and mints the
  // id, so a create-only caller sends just the project.
  const name = String(fields.name || "").trim();
  const id = String(fields.id || "").trim();
  if (id && !UUID_RE.test(id)) return Response.json({ success: false, error: "session id must be a valid UUID" }, { status: 400 });
  const project = String(fields.project || "").trim();
  if (!project) return Response.json({ success: false, error: "missing project" }, { status: 400 });
  const agentBin = String(fields.agentBin || "").trim();
  if (agentBin && !looksLikeAgentBin(agentBin)) {
    return Response.json(
      { success: false, error: `Agent bin must be the binary alone, without arguments: "${agentBin}". Put extra arguments in args.` },
      { status: 400 },
    );
  }
  const args = String(fields.args || "").trim();
  return { name: name || undefined, id: id || undefined, project, agentBin: agentBin || undefined, args: args || undefined };
}

/** Reopen or create a session: session-create with its project and optional name, id, agent bin and args. */
export async function reopenSession(request: Request, deps: ReopenDeps = defaultDeps): Promise<Response> {
  const parsed = validate(await readJsonBody(request));
  if (parsed instanceof Response) return parsed;
  const { name, id, project, agentBin, args } = parsed;

  // The project must be known from the project list, not from its sessions:
  // a fresh project with no sessions yet must still get its first session.
  const resolved = await deps.resolveProject(project);
  if (!resolved.ok) return Response.json({ success: false, error: resolved.message || "project not found" }, { status: 404 });

  let result: ReopenExecuteResult;
  try {
    result = await deps.execute({
      command: "session-create",
      project,
      ...(name ? { name } : {}),
      ...(id ? { id } : {}),
      ...(agentBin ? { agentBin } : {}),
      ...(args ? { args } : {}),
      json: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
  if (!result?.success) {
    const message = result?.message || "reopen failed";
    const status = result?.data?.statusCode ?? 500;
    // A session that was created but never came online is not an error: the
    // page offers "Open anyway →" (online: false with a 200).
    if (result?.data?.online === false && result.data.sessionId) {
      const data = result.data;
      return Response.json({
        success: true,
        sessionId: data.sessionId,
        ...(data.name ? { name: data.name } : {}),
        ...(data.pid !== undefined ? { pid: data.pid } : {}),
        online: false,
      });
    }
    const safe = [400, 404, 409, 500].includes(status) ? status : 500;
    return Response.json({ success: false, error: message }, { status: safe });
  }

  const data = result.data ?? {};
  const sessionId = data.sessionId ?? id;
  const sessionName = data.name ?? name;
  // Look the status up by the returned session id: re-resolving by project
  // could report another session's status.
  const all = await deps.readSessions(true);
  const live = sessionId ? all.find((s) => s.sessionId === sessionId) : undefined;
  const body: {
    success: true;
    sessionId?: string;
    name?: string;
    pid?: number;
    status?: string;
    online?: boolean;
  } = {
    success: true,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionName ? { name: sessionName } : {}),
  };
  if (data.pid !== undefined) body.pid = data.pid;
  if (live?.status) body.status = live.status;
  if (typeof live?.online === "boolean") body.online = live.online;
  return Response.json(body);
}

export async function POST(request: Request): Promise<Response> {
  return reopenSession(request);
}
