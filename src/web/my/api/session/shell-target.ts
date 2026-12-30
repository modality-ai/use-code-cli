import { sessionOfProcess } from "../../../../lib/sessions";
import { resolveSessionTarget } from "../../session/[name]/session-data";

/**
 * What the `session` command calls the session a page asks for: by its process,
 * which stays the same over /clear, else by name. Null: no such session.
 */
export async function shellTarget(name: string, process: unknown): Promise<string | null> {
  const followed = await sessionOfProcess(process);
  return followed ? String(followed.pid) : resolveSessionTarget(name);
}
