import { findPtyLaunch, type PtyLaunchMatch } from "./pty-launch";
import { resolveOneSession } from "./session-candidates";
import { readSessions, type SessionInfo } from "./sessions";

interface PtySessionDeps {
  readSessions: (all: boolean) => Promise<SessionInfo[]>;
  resolveOffline: (target: string) => Promise<SessionInfo | undefined>;
  findPtyLaunch: (pid: number | null | undefined) => Promise<PtyLaunchMatch | undefined>;
}

/** One session and, when it runs inside a live pty job, that job. */
export type PtySessionResolution = { session: SessionInfo; pty?: PtyLaunchMatch } | { error: string };

/**
 * Resolves `target` (name, sessionId or pid, the same handles `use-code-cli
 * session` accepts) to exactly one session, then matches an online session's
 * pid against the pty jobs. Never throws: a failed session read comes back as
 * `{ error }`, and a failed pty lookup returns the session without `pty`.
 */
export async function findPtyLaunchForSession(
  target: string,
  deps: Partial<PtySessionDeps> = {},
): Promise<PtySessionResolution> {
  let session: SessionInfo;
  try {
    const resolved = await resolveOneSession(target, deps.readSessions ?? readSessions, {
      resolveOffline: deps.resolveOffline,
    });
    if ("error" in resolved) return resolved;
    session = resolved.session;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  if (!session.online) return { session };
  try {
    const pty = await (deps.findPtyLaunch ?? findPtyLaunch)(session.pid);
    return pty ? { session, pty } : { session };
  } catch {
    // The pty state is best-effort: the session alone is still an answer.
    return { session };
  }
}
