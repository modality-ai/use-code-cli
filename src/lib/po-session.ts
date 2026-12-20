/**
 * Product-owner (PO) session recognition, shared by the web session switcher
 * and server-side callers such as schedulers and status watchers.
 *
 * The PO is data, not a guess: each project stores its PO session name
 * (`use-code-cli project` prints it as `po`: the stored override or
 * `po-<folder name>`), and the running session with that name is the PO.
 * Hero is deliberately not consulted - a SARAH session is only the PO when
 * the project names it.
 */

/** The fields PO recognition reads; any session-shaped record qualifies. */
export interface PoCandidate {
  name?: string | null;
  sessionId?: string | null;
}

/** The name a session is addressed by: its name, or its session id. */
function poDisplayName(s: PoCandidate | null | undefined): string {
  return String(s?.name || s?.sessionId || "");
}

/**
 * The one session in `list` that is the project's PO, or undefined when none
 * is running. `projectPo` is the project's PO name; without it there is no PO.
 */
export function recognizePoSession<T extends PoCandidate>(
  list: readonly T[] | null | undefined,
  projectPo?: string | null,
): T | undefined {
  if (!Array.isArray(list)) return undefined;
  const want = String(projectPo ?? "").trim();
  if (!want) return undefined;
  return list.find((s): s is T => Boolean(s) && poDisplayName(s) === want);
}
