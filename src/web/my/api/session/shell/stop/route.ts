import { logShellStop, stopForPage } from "../../../../../../lib/session-stop-log";
import { readJsonBody } from "../../../../../../lib/web/request";
import { aiTool } from "../../../../../../scripts/index";
import { shellTarget } from "../../shell-target";

/**
 * End one command of a session, with `session <target> --shell-stop <id>`:
 * { name, process, id }, `id` its tool call. Answers when all its processes are
 * gone, or after about 7 seconds. The command logs what it does, as asked by
 * this page.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  const id = String(body?.id || "").trim();
  const answer = (status: number, error: string) => Response.json({ success: false, error }, { status });
  if (!name || !id) return answer(400, "missing name or id");

  return stopForPage({ request, asked: name, confirmed: body?.confirmed === true }, async () => {
    const refuse = (status: number, error: string) => {
      logShellStop({ asked: name, shell: id, outcome: `not stopped: ${error}` });
      return answer(status, error);
    };
    const target = await shellTarget(name, body?.process);
    if (!target) return refuse(404, "Session not found.");
    let result: { success?: boolean; message?: string; data?: { found?: boolean; reason?: string } };
    try {
      result = (await aiTool.execute({ command: "session", target, "shell-stop": id, json: true })) as typeof result;
    } catch (error) {
      return refuse(500, error instanceof Error ? error.message : String(error));
    }
    if (result?.success) return Response.json({ success: true });
    // With a reason, the command has logged it.
    if (result?.data?.reason) return answer(result.data.found ? 409 : 404, result.data.reason);
    return refuse(404, result?.message ?? "Session not found.");
  });
}
