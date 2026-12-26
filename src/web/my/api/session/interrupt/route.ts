import { readJsonBody } from "../../../../../lib/web/request";
import { sessionOfProcess } from "../../../../../lib/sessions";
import { resolveSessionFuzzy } from "../resolve-session";
import { aiTool } from "../../../../../scripts/index";

/**
 * Interrupt a session's running turn: the Escape semantics of claude-code-cli.
 *
 * There is no pause/resume pair behind this any more. The route stops the turn,
 * discards whatever was held for the session, and leaves nothing gated, so the
 * next message the user submits is simply the next turn. (The queue is still
 * held for the length of the stop itself - see session-interrupt.ts - or a
 * drainer would deliver into the seconds it takes.)
 *
 * Not /stop: that route kills a session outright, which is the opposite of
 * leaving it alive and ready for the next message.
 */

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  // The process the page shows comes first: after /clear it has another session
  // id, which the page may not know yet.
  const name = (await sessionOfProcess(body?.process))?.sessionId ?? String(body?.name || "").trim();
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });
  console.log("[interrupt] POST: name=%s", name);

  const s = await resolveSessionFuzzy(name, { log: (line) => console.log("[interrupt] %s", line) });
  if (!s) {
    console.log("[interrupt] session not found: %s", name);
    return Response.json({ success: false, error: "session not found" }, { status: 404 });
  }
  if (!s.online) {
    console.log("[interrupt] session offline, cannot interrupt: %s", name);
    return Response.json({ success: false, error: "session is offline; cannot interrupt it" }, { status: 409 });
  }

  type InterruptResult = {
    success?: boolean;
    message?: string;
    data?: { pid?: number; name?: string; stopped?: boolean; via?: string; frozen?: boolean; idle?: boolean; confirmed?: boolean; discarded?: number; discardedIds?: string[] };
  };
  // The pid, not the name. This route matches fuzzily on purpose (a URL slug
  // goes stale when the session is auto-titled later), while send-hold resolves
  // its target exactly and refuses an ambiguous one. Handing over the name
  // would resolve the session a second time under stricter rules, and a fuzzy
  // match that only this route can make would come back "no session matches"
  // - a 500 over a session that was resolved right here.
  let result: InterruptResult;
  try {
    result = (await aiTool.execute({ command: "send-hold", target: String(s.pid), stop: true, json: true })) as InterruptResult;
  } catch (err) {
    // Nothing was stopped and the envelope the client reads has to say so; an
    // uncaught throw reaches it as a framework 500 with no `error` field.
    const message = err instanceof Error ? err.message : String(err);
    console.log("[interrupt] interrupt threw: %s", message);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
  console.log("[interrupt] interrupt result: success=%s message=%s", result?.success, result?.message);
  if (!result?.success) {
    // 409: the session is there but nothing could stop the turn; 500 otherwise.
    const status = /could not stop the turn/i.test(result?.message || "") ? 409 : 500;
    return Response.json({ success: false, error: result?.message || "interrupt failed" }, { status });
  }

  const data = result.data;
  return Response.json({
    success: true,
    turnStopped: data?.stopped === true,
    via: data?.via ?? null,
    // Escape and the "now" abort report whether they were seen to work; null
    // for the other paths, where the stop is not in doubt. Never defaulted to
    // true: an unconfirmed stop must not reach the UI as a stopped turn.
    confirmed: data?.via === "now" || data?.via === "terminal" ? data?.confirmed === true : null,
    // True when the ladder had to leave the process SIGSTOP'd. Nothing resumes
    // it - the next message thaws it on delivery - so this is a caution the UI
    // shows, not a control it offers.
    frozen: data?.frozen === true,
    idle: data?.idle === true,
    // How many typed-ahead messages the interrupt threw away. The user queued
    // them, so they are told, not silently dropped.
    discarded: data?.discarded ?? 0,
    // Which ones, so the chat can mark those very messages as not delivered.
    discardedIds: data?.discardedIds ?? [],
    message: result.message,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    status: s.status || "idle",
  });
}
