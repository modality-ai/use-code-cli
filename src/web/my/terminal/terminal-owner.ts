import { fetchSessions, type LiveSession } from "../../../lib/live";

/** The session a terminal page's PTY job belongs to (for the breadcrumb). */
export interface TerminalOwner {
  name: string;
  sessionId: string;
}

/**
 * The live session whose pty job is `jobId`, from the sessions list. That
 * list's `ptyJobId` comes from findPtyLaunch (the same match `session` and
 * `ps --attach` use), so this adds no mapping of its own. Null when no live
 * session runs in that job: a scratch job, or a session with no record.
 */
export function ownerOf(list: readonly LiveSession[] | null | undefined, jobId: string): TerminalOwner | null {
  const id = String(jobId || "").trim();
  if (!id || !Array.isArray(list)) return null;
  const s = list.find((x) => x?.ptyJobId === id);
  const sessionId = String(s?.sessionId || "").trim();
  if (!s || !sessionId) return null;
  return { name: String(s.name || sessionId), sessionId };
}

/** One lookup per page load; a failing listing never fails the page. */
export async function loadTerminalOwner(
  jobId: string,
  list: () => Promise<LiveSession[]> = fetchSessions,
): Promise<TerminalOwner | null> {
  if (!jobId) return null;
  try {
    return ownerOf(await list(), jobId);
  } catch {
    return null;
  }
}
