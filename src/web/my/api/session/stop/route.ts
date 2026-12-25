import { readJsonBody } from "../../../../../lib/web/request";
import { resolveSessionFuzzy } from "../resolve-session";
import { statusForFailure } from "../status-for-failure";
import { aiTool } from "../../../../../scripts/index";

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });

  const s = await resolveSessionFuzzy(name);
  if (!s) return Response.json({ success: false, error: "session not found" }, { status: 404 });
  if (!s.online) return Response.json({ success: false, error: "session is offline; cannot stop it" }, { status: 409 });

  let result: { success?: boolean; message?: string; data?: { pid?: number; name?: string; sessionId?: string } };
  try {
    result = (await aiTool.execute({ command: "session", target: String(s.pid), stop: true, json: true })) as typeof result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = statusForFailure(message);
    return Response.json({ success: false, error: message }, { status });
  }

  if (!result?.success) {
    const message = result?.message || "stop failed";
    return Response.json({ success: false, error: message }, { status: statusForFailure(message) });
  }

  const data = result.data as { pid?: number; name?: string; sessionId?: string } | undefined;
  return Response.json({
    success: true,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    sessionId: data?.sessionId ?? s.sessionId,
  });
}
