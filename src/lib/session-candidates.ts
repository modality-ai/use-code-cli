/**
 * Shared "which session did you mean?" resolution and candidate rendering.
 *
 * Every command that resolves a session by name / sessionId / pid goes through
 * resolveOneSession, so they all accept the same handles and refuse with the
 * same wording; the handle shown is always the stable one to copy — the
 * sessionId, never the ephemeral pid.
 */

import { findSessions, resolveOfflineSession, sessionLabel, type SessionInfo } from "./sessions";

/** The fields a candidate row needs. `SessionInfo` and `LiveSession` both fit. */
export interface SessionCandidate {
  name?: string;
  sessionId: string;
  cwd: string;
}

/** Label function, injectable so commands and tests can override it. */
export type SessionCandidateLabel<T extends SessionCandidate = SessionCandidate> = (s: T) => string;

/**
 * One indented line per session: `<label>  id=<sessionId>  <cwd>`.
 * Accepts a `readonly` list so callers can pass their matches straight through.
 */
export function describeSessionCandidates<T extends SessionCandidate>(
  sessions: readonly T[],
  label: SessionCandidateLabel<T> = sessionLabel,
): string {
  return sessions.map((s) => `  ${label(s)}  id=${s.sessionId}  ${s.cwd}`).join("\n");
}

/**
 * The standard refusal when a target names more than one session:
 * `"<target>" is ambiguous; use a full name or sessionId:` followed by the
 * candidate rows, then a `Matching session ids:` section listing each id.
 */
export function ambiguousSessionMessage<T extends SessionCandidate>(
  target: string,
  sessions: readonly T[],
  label?: SessionCandidateLabel<T>,
): string {
  const ids = sessions.map((s) => `  ${s.sessionId}`).join("\n");
  return `"${target}" is ambiguous; use a full name or sessionId:\n${describeSessionCandidates(sessions, label)}\nMatching session ids:\n${ids}`;
}

/**
 * The standard refusal when a target was omitted but several sessions qualify.
 * `prefix` is the lead-in, e.g. "Multiple sessions match; specify a target".
 */
export function chooseSessionMessage<T extends SessionCandidate>(
  prefix: string,
  sessions: readonly T[],
  label?: SessionCandidateLabel<T>,
): string {
  return `${prefix}:\n${describeSessionCandidates(sessions, label)}`;
}

/** One resolved session, or the refusal to print instead. */
export type SessionResolution = { session: SessionInfo } | { error: string };

/**
 * Resolve exactly one session from a name, sessionId or pid: live sessions
 * first, then a direct sessionId lookup for an offline one (which skips the
 * full scan), then the full scan for name and prefix matching.
 *
 * Shared so `session`, `send-hold` and anything else that takes a target cannot
 * drift into accepting different handles for the same session.
 */
export async function resolveOneSession(
  target: string,
  readSessionsFn: (all: boolean) => Promise<SessionInfo[]>,
  deps: {
    resolveOffline?: (target: string) => Promise<SessionInfo | undefined>;
    label?: SessionCandidateLabel<SessionInfo>;
  } = {},
): Promise<SessionResolution> {
  const resolveOffline = deps.resolveOffline ?? resolveOfflineSession;
  let matches = findSessions(await readSessionsFn(false), target);
  if (matches.length === 0) {
    const offline = await resolveOffline(target);
    matches = offline ? [offline] : findSessions(await readSessionsFn(true), target);
  }
  if (matches.length === 0) {
    return { error: `No session matches "${target}". Try: use-code-cli sessions --all` };
  }
  if (matches.length > 1) {
    return { error: ambiguousSessionMessage(target, matches, deps.label) };
  }
  const session = matches[0];
  return session ? { session } : { error: `No session matches "${target}".` };
}
