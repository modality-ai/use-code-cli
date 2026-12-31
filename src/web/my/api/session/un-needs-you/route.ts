import { readJsonBody } from "../../../../../lib/web/request";
import { clearSessionsCache } from "../../../../../lib/live";
import { aiTool } from "../../../../../scripts/index";
import { resolveSessionFuzzy } from "../resolve-session";
import { statusForFailure } from "../status-for-failure";

type SessionResult = { success?: boolean; message?: string; data?: { asksUser?: string | null } };

/** INFO: Handles the "No reply needed" button. The body holds the session's `name` and the `question` its card shows. */
export async function POST(request: Request): Promise<Response> {
  const fail = (error: string, status: number) => Response.json({ success: false, error }, { status });
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  const question = String(body?.question || "").trim();
  if (!name || !question) return fail("missing name or question", 400);

  const s = await resolveSessionFuzzy(name);
  if (!s) return fail("session not found", 404);
  if (!s.online) return fail("session is offline", 409);

  const run = async (options: Record<string, unknown>) => {
    const result = (await aiTool.execute({ command: "session", target: String(s.pid), json: true, ...options })) as SessionResult;
    if (!result?.success) throw new Error(result?.message || "request failed");
    return result;
  };
  try {
    // REASON: The page may be a few seconds old, so a question the user has not seen yet is never dismissed.
    const asked = (await run({})).data?.asksUser?.trim();
    if (asked && asked !== question) return fail("the session has asked something else since", 409);
    if (asked) await run({ "un-needs-you": true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(message, statusForFailure(message));
  }
  // REASON: The cached session list still holds the dismissed question, so it is dropped before the next listing.
  clearSessionsCache();
  return Response.json({ success: true, sessionId: s.sessionId });
}
