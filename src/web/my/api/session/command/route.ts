import { readJsonBody } from "../../../../../lib/web/request";
import { findPaletteCommand } from "../../../../../lib/palette-commands";
import { resolveSessionFuzzy } from "../resolve-session";
import { statusForFailure } from "../status-for-failure";
import { aiTool } from "../../../../../scripts/index";

/**
 * POST /my/api/session/command  { id, target }
 *
 * Runs one predefined switcher command (lib/palette-commands.ts) on a session,
 * in-process. The body names only the command's id: the execute args come from
 * RUN below, so the browser can never send a command line, a flag or a
 * sub-command.
 */
const RUN: Record<string, (target: string) => Record<string, unknown>> = {
  "session-info": (target) => ({ command: "session", target, json: true }),
};

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const id = typeof body?.id === "string" ? body.id : "";
  const run = Object.hasOwn(RUN, id) && findPaletteCommand(id) ? RUN[id] : undefined;
  if (!run) return Response.json({ success: false, error: `unknown command "${id}"` }, { status: 400 });

  const target = typeof body?.target === "string" ? body.target.trim() : "";
  if (!target) return Response.json({ success: false, error: "missing target" }, { status: 400 });

  const s = await resolveSessionFuzzy(target);
  if (!s) return Response.json({ success: false, error: "session not found" }, { status: 404 });

  // The CLI resolves exactly, so it gets the resolved handle, never the loose
  // name: the pid for a live session (forks can share a sessionId), the
  // sessionId once it is offline (its pid no longer resolves).
  const cliTarget = s.online && s.pid ? String(s.pid) : (s.sessionId ?? target);

  const started = performance.now();
  let result: { success?: boolean; message?: string };
  try {
    result = (await aiTool.execute(run(cliTarget))) as typeof result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: statusForFailure(message) });
  }
  const ms = Math.round(performance.now() - started);

  if (!result?.success) {
    const message = result?.message || "command failed";
    return Response.json({ success: false, error: message, ms }, { status: statusForFailure(message) });
  }
  return Response.json({ success: true, message: result.message ?? "", ms });
}
