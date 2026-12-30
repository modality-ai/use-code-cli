import { readJsonBody } from "../../../../../lib/web/request";
import { sessionOfProcess } from "../../../../../lib/sessions";
import type { StoppedCommand } from "../../../../../lib/session-shells";
import { resolveSessionFuzzy } from "../resolve-session";
import { aiTool } from "../../../../../scripts/index";

/**
 * REASON: This is not /stop, which kills the session. An interrupt leaves it alive with nothing held,
 * so the user's next message is the next turn.
 */

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  // REASON: The process is tried first because /clear gives the session a new id that the page may not
  // know yet.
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
    data?: { pid?: number; name?: string; stopped?: boolean; via?: string; frozen?: boolean; idle?: boolean; confirmed?: boolean; discarded?: number; discardedIds?: string[]; commands?: StoppedCommand[] };
  };
  // REASON: The pid is passed because send-hold matches names exactly, so a name that only the fuzzy
  // match in this route accepts would fail there.
  let result: InterruptResult;
  try {
    result = (await aiTool.execute({ command: "send-hold", target: String(s.pid), stop: true, json: true })) as InterruptResult;
  } catch (err) {
    // REASON: The client reads `error`, and an uncaught throw would reach it as a framework 500
    // without that field.
    const message = err instanceof Error ? err.message : String(err);
    console.log("[interrupt] interrupt threw: %s", message);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
  // REASON: The message names the commands that were ended, and a command can hold a password, so the
  // console gets only their number then.
  const commandsStopped = result?.data?.commands?.length ?? 0;
  const said = commandsStopped > 0 ? `(left out: it names ${commandsStopped} stopped command(s))` : result?.message;
  console.log("[interrupt] interrupt result: success=%s via=%s message=%s", result?.success, result?.data?.via, said);
  if (!result?.success) {
    // INFO: 409 means that the session exists but its turn could not be stopped. 500 is any other
    // failure.
    const status = /could not stop the turn/i.test(result?.message || "") ? 409 : 500;
    return Response.json({ success: false, error: result?.message || "interrupt failed" }, { status });
  }

  const data = result.data;
  return Response.json({
    success: true,
    turnStopped: data?.stopped === true,
    via: data?.via ?? null,
    // REASON: Only Escape and the "now" abort report whether they worked; null means that the stop is
    // not in doubt. A missing confirmation counts as unconfirmed, so the UI never shows a false stop.
    confirmed: data?.via === "now" || data?.via === "terminal" ? data?.confirmed === true : null,
    // INFO: True when the process was left in SIGSTOP. Delivering the next message wakes it.
    frozen: data?.frozen === true,
    idle: data?.idle === true,
    // REASON: The user queued these messages, so the UI must tell them how many were discarded.
    discarded: data?.discarded ?? 0,
    // REASON: The chat needs the ids to mark these messages as not delivered.
    discardedIds: data?.discardedIds ?? [],
    // INFO: A count of the foreground commands that were ended before the turn was stopped.
    commandsStopped,
    message: result.message,
    pid: data?.pid ?? s.pid,
    name: data?.name ?? s.name ?? name,
    status: s.status || "idle",
  });
}
