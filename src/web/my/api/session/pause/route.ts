import { readSessions, findSessionsFuzzy, type SessionInfo } from "../../../../../lib/sessions";
import { readJsonBody } from "../../../../../lib/web/request";
import { pickBestSession } from "../../../session/[name]/session-data";
import { aiTool } from "../../../../../scripts/index";

async function resolveSession(name: string): Promise<SessionInfo | null> {
  console.log("[pause] resolveSession: name=%s (live)", name);
  let all = await readSessions(false);
  let matches = findSessionsFuzzy(all, name);
  if (matches.length === 0) {
    console.log("[pause] resolveSession: no live match, retrying all sessions");
    all = await readSessions(true);
    matches = findSessionsFuzzy(all, name);
  }
  const resolved = matches.length === 0 ? null : pickBestSession(matches);
  console.log("[pause] resolveSession: resolved=%s", resolved ? `${resolved.name ?? resolved.sessionId} pid=${resolved.pid} online=${resolved.online} status=${resolved.status}` : "null");
  return resolved;
}

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  // turn: stop the running turn in band, keeping the process (and input)
  // alive. Absent/false keeps the SIGSTOP freeze, which is a separate feature.
  //
  // The two are not symmetric and only one has a caller in the browser: the web
  // Pause button always sends turn:true, so the freeze branch below exists for
  // API and `use-code-cli session --pause` parity, not for the UI. The
  // consequence is easy to misread, so state it: in the web client a `paused`
  // (Resume-offered) session can only come from the stop ladder's SIGSTOP last
  // resort, or from reloading a page whose session was already frozen - never
  // from pressing Pause on a healthy session.
  const turn = body?.turn === true;
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });
  console.log("[pause] POST: name=%s turn=%s", name, turn);

  const s = await resolveSession(name);
  if (!s) {
    console.log("[pause] session not found: %s", name);
    return Response.json({ success: false, error: "session not found" }, { status: 404 });
  }
  if (!s.online) {
    console.log("[pause] session offline, cannot pause: %s", name);
    return Response.json({ success: false, error: "session is offline; cannot pause it" }, { status: 409 });
  }

  // Turn mode goes through `send-hold --pause`: stopping the turn and holding
  // the target's queue are one action, or a queued message restarts the session
  // seconds later (and delivery SIGCONTs a frozen one). Without --turn this is
  // the separate SIGSTOP freeze, which `session --pause` still owns.
  const result = (await aiTool.execute(
    turn
      ? { command: "send-hold", target: name, pause: true, json: true }
      : { command: "session", target: name, pause: true, json: true },
  )) as {
    success?: boolean;
    message?: string;
    data?: { pid?: number; name?: string; pause?: string; stopped?: boolean; via?: string; frozen?: boolean; idle?: boolean; confirmed?: boolean; queueHeld?: boolean };
  };
  console.log("[pause] pause result: success=%s message=%s", result?.success, result?.message);
  if (!result?.success) {
    // 409: the session is there but nothing could stop the turn; 500 otherwise.
    const status = turn && /could not stop the turn/i.test(result?.message || "") ? 409 : 500;
    return Response.json({ success: false, error: result?.message || "pause failed" }, { status });
  }

  const data = result.data as { pid?: number; name?: string; pause?: string; stopped?: boolean; via?: string; frozen?: boolean; idle?: boolean; confirmed?: boolean; queueHeld?: boolean } | undefined;

  // Turn mode: never report a paused/idle session unless the last-resort
  // SIGSTOP actually froze it - then `paused` is true so the UI offers Resume.
  if (turn) {
    const frozen = data?.via === "sigstop";
    return Response.json({
      success: true,
      paused: frozen,
      turnStopped: data?.stopped === true,
      via: data?.via ?? null,
      // Only the "now" abort reports whether it was seen to work; null for every
      // other path, where the stop is not in doubt. Never defaulted to true: an
      // unconfirmed stop must not reach the UI as a stopped turn.
      confirmed: data?.via === "now" ? data?.confirmed === true : null,
      // The session needs Resume before it can act again.
      frozen,
      idle: data?.idle === true,
      // Every successful pause holds the queue, not only the SIGSTOP one, so
      // the client needs this to know Resume is the control that clears it.
      queueHeld: data?.queueHeld === true,
      message: result.message,
      pid: data?.pid ?? s.pid,
      name: data?.name ?? s.name ?? name,
      status: s.status || "idle",
    });
  }

  // For a SIGSTOP-based pause the process is frozen and will never update its
  // transcript, so treat it as paused/idle immediately instead of polling.
  if (data?.pause === "sigstop") {
    return Response.json({
      success: true,
      paused: true,
      pid: data?.pid ?? s.pid,
      name: data?.name ?? s.name ?? name,
      status: "idle",
    });
  }

  // Non-sigstop pause isn't produced by the current `session --pause` path; treat
  // the request as successful with the session's reported status.
  return Response.json({
    success: true,
    paused: true,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    status: s.status || "idle",
  });
}
