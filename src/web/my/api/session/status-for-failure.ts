/**
 * HTTP status for a failed `session` CLI call, read from its error text. Shared
 * by the /my/api/session routes that hand a resolved pid to the CLI.
 */
export function statusForFailure(message: string): number {
  const m = (message || "").toLowerCase();
  // The route targets a pid, so a numeric no-match means it exited after resolution.
  if (/no session matches "\d+"/.test(m)) return 409;
  if (/not found|no session matches/.test(m)) return 404;
  if (/no such process|esrch|offline|ambiguous|already gone|already stopped/.test(m)) return 409;
  return 500;
}
