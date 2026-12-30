import { readJsonBody } from "../../../../../lib/web/request";
import { resolveSessionFuzzy } from "../resolve-session";
import { statusForFailure } from "../status-for-failure";
import { aiTool } from "../../../../../scripts/index";
import { clearSessionsCache } from "../../../../../lib/live";
import { sessionOfProcess } from "../../../../../lib/sessions";
import { logSessionStop } from "../../../../../lib/session-stop-log";

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  const confirmed = body?.confirmed === true;
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });

  // A page stopping its own session names the process too: after /clear that
  // process runs under another session id than the one the page still knows.
  const running = await sessionOfProcess(body?.process);
  const s = running ? { ...running, online: true } : await resolveSessionFuzzy(name);
  if (!s) {
    logSessionStop(request, { asked: name, outcome: "not-found", confirmed });
    return Response.json({ success: false, error: "session not found" }, { status: 404 });
  }
  const log = (outcome: string) =>
    logSessionStop(request, { asked: name, session: s.name ?? s.sessionId, sessionId: s.sessionId, cwd: s.cwd, pid: s.pid, outcome, confirmed });
  if (!s.online) {
    log("offline");
    return Response.json({ success: false, error: "session is offline; cannot stop it" }, { status: 409 });
  }
  // S4: every stop is traceable (which session, from which page/client), BEFORE
  // the signal: a stopped session may be the one that would have noticed.
  log("stopping");

  let result: { success?: boolean; message?: string; data?: { pid?: number; name?: string; sessionId?: string } };
  try {
    result = (await aiTool.execute({ command: "session", target: String(s.pid), stop: true, json: true })) as typeof result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = statusForFailure(message);
    log(`threw: ${message}`);
    return Response.json({ success: false, error: message }, { status });
  }

  if (!result?.success) {
    const message = result?.message || "stop failed";
    log(`failed: ${message}`);
    return Response.json({ success: false, error: message }, { status: statusForFailure(message) });
  }

  // The next listing must not still name it (the page's chips, other pages).
  clearSessionsCache();

  const data = result.data as { pid?: number; name?: string; sessionId?: string } | undefined;
  return Response.json({
    success: true,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    sessionId: data?.sessionId ?? s.sessionId,
  });
}
