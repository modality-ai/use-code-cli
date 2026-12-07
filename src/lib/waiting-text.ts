import { isPermissionPromptWaiting } from "./permission-prompt";

/**
 * Waiting vocabulary shared by the transcript indicator and the sessions list,
 * so both pages describe a waiting session the same way without one importing
 * the other's component module.
 */

export type IndicatorPhase = "busy" | "waiting";

/** Max visible characters of the waiting reason; the full text stays in
 *  the title and the sr-only announcement. */
const SHORT_REASON_CHARS = 60;

/** One-line version of the waiting reason for the truncated indicator. */
export function shortReason(reason?: string | null, maxChars = SHORT_REASON_CHARS): string {
  const why = (reason || "").replace(/\s+/g, " ").trim();
  if (why.length <= maxChars) return why;
  return why.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

/**
 * Where a waiting session must be answered: a permission prompt is approved in
 * the terminal, other waits need the user here. Exported so the indicator's
 * screen-reader text uses the same wording as the visible line.
 */
export function waitingWhere(reason?: string | null): string {
  return isPermissionPromptWaiting({ status: "waiting", waitingFor: reason })
    ? "Waiting for approval in the terminal"
    : "Waiting for you";
}

export function indicatorText(phase: IndicatorPhase, reason?: string | null): string {
  if (phase === "waiting") {
    const why = shortReason(reason);
    const where = waitingWhere(reason);
    return why ? `${where} · ${why}` : where;
  }
  return "Running";
}
