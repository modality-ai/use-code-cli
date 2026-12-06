/**
 * Shared rendering for "which session did you mean?" candidate lists.
 *
 * Every command that resolves a session by name / sessionId / pid prints the
 * same rows and offers the same correction, so the handle shown is always the
 * stable one to copy — the sessionId, never the ephemeral pid.
 */

import { sessionLabel } from "./sessions";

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
 * candidate rows.
 */
export function ambiguousSessionMessage<T extends SessionCandidate>(
  target: string,
  sessions: readonly T[],
  label?: SessionCandidateLabel<T>,
): string {
  return `"${target}" is ambiguous; use a full name or sessionId:\n${describeSessionCandidates(sessions, label)}`;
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
