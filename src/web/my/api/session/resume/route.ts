import { readSessions, findSessionsFuzzy, type SessionInfo } from "../../../../../lib/sessions";
import { readJsonBody } from "../../../../../lib/web/request";
import { pickBestSession } from "../../../session/[name]/session-data";
import { aiTool } from "../../../../../scripts/index";

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });

  let all = await readSessions(false);
  let matches = findSessionsFuzzy(all, name);
  if (matches.length === 0) {
    all = await readSessions(true);
    matches = findSessionsFuzzy(all, name);
  }
  const s = matches.length === 0 ? null : pickBestSession(matches);
  if (!s) return Response.json({ success: false, error: "session not found" }, { status: 404 });
  if (!s.online) return Response.json({ success: false, error: "session is offline; cannot unpause it" }, { status: 409 });

  // Resume is the mirror of Pause, so it goes through the same command: SIGCONT
  // the process, release the hold gate, and hand the queue back to a drainer so
  // messages held during the pause are delivered one turn at a time.
  const result = (await aiTool.execute({ command: "send-hold", target: name, resume: true, json: true })) as {
    success?: boolean;
    message?: string;
    data?: { pid?: number; name?: string; queueReleased?: boolean; wasFrozen?: boolean };
  };
  if (!result?.success) {
    return Response.json({ success: false, error: result?.message || "unpause failed" }, { status: 500 });
  }

  const data = result.data as { pid?: number; name?: string; queueReleased?: boolean; wasFrozen?: boolean } | undefined;
  return Response.json({
    success: true,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    // False when the queue was not held in the first place, so the client can
    // tell "released your held messages" from a plain SIGCONT.
    queueReleased: data?.queueReleased === true,
    // True when a SIGSTOP'd process was thawed: the frozen turn resumes with it,
    // so the UI must not imply Resume returns the session to a clean idle state.
    wasFrozen: data?.wasFrozen === true,
    message: result.message,
    // Only an unfrozen resume leaves the session idle. A thawed one is back on
    // the turn it was frozen mid-way through, and this route never read its
    // status, so it reports nothing rather than claiming idle.
    status: data?.wasFrozen === true ? null : "idle",
  });
}
