import { isPermissionPromptWaiting } from "./permission-prompt";

/**
 * Waiting vocabulary shared by the transcript indicator, the session switcher,
 * the sessions list and the CLI, so every surface describes a waiting session
 * with the same words and none of them re-reads Claude Code's raw string.
 */

export type IndicatorPhase = "busy" | "waiting" | "stopped";

/** The reasons we have wording for; "other" carries anything Claude Code adds later. */
export type WaitingKind = "permission" | "input" | "dialog" | "worker" | "sandbox" | "goal" | "question" | "other";

export interface WaitingState {
  kind: WaitingKind;
  /** Human wording for this reason, identical on every surface. */
  label: string;
  /** Claude Code's own words, whitespace-collapsed and never dropped. */
  raw: string;
  /** What the raw reason adds beyond the matched phrase (a prompt's command,
   *  a question): "" when the label already says everything it said. */
  detail: string;
  /** Only a permission prompt may be approved from outside its terminal. */
  approvable: boolean;
  /** The reason is older than WAITING_STALE_MS, so it may no longer hold. */
  stale: boolean;
}

/**
 * Claude Code writes waitingFor only when the reason changes, so a session file
 * untouched for this long may describe a wait that has since moved on. Past the
 * threshold the reason is marked, never dropped.
 */
export const WAITING_STALE_MS = 10 * 60 * 1000;
export const STALE_MARKER = "(maybe stale)";

const GENERIC_LABEL = "Waiting for you";
const PERMISSION_LABEL = "Waiting for approval in the terminal";
const QUESTION_LABEL = "Asked you a question";

/**
 * Whether a session ended its turn asking the user something: idle (never
 * waiting, which always wins, and never busy, which means the question was
 * answered) with the question its last reply ended on (see asks-user.ts).
 */
export function asksUserQuestion(s: { status?: string | null; asksUser?: string | null }): boolean {
  return s?.status === "idle" && !!(s.asksUser || "").trim();
}

/**
 * Known waitingFor strings -> kind and wording. A permission prompt is not
 * listed: permission-prompt.ts owns that test, because it also decides who may
 * be approved from outside the terminal and both must never disagree.
 */
const KNOWN_REASONS = new Map<string, { kind: WaitingKind; label: string }>([
  ["input needed", { kind: "input", label: "Waiting for your input in the terminal" }],
  ["dialog open", { kind: "dialog", label: "Waiting on an open dialog in the terminal" }],
  ["worker request", { kind: "worker", label: "Waiting on a worker request" }],
  ["sandbox request", { kind: "sandbox", label: "Waiting on a sandbox request" }],
  // Claude Code proposed a goal and holds until the person approves it in the
  // terminal; an approval of a goal, never a permission prompt, so not approvable.
  ["goal proposal", { kind: "goal", label: "Waiting for you to approve a goal" }],
]);

/** The bare permission wording; longer permission strings name the command and keep it. */
const PERMISSION_PHRASE = "permission prompt";

/** A known phrase matches its own wording, or that wording followed by detail
 *  ("input needed: pick one"), never a word that merely starts the same. */
function matchesPhrase(key: string, phrase: string): boolean {
  return key === phrase || key.startsWith(phrase + " ") || key.startsWith(phrase + ":");
}

/** Max visible characters of an unknown waiting reason; the full text stays in
 *  the title and the sr-only announcement. */
const SHORT_REASON_CHARS = 60;

/** One-line version of the waiting reason for the truncated indicator. */
export function shortReason(reason?: string | null, maxChars = SHORT_REASON_CHARS): string {
  const why = (reason || "").replace(/\s+/g, " ").trim();
  if (why.length <= maxChars) return why;
  return why.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

/** Session-file wording, normalized for lookup: case, spacing and trailing punctuation. */
function lookupKey(reason: string): string {
  return reason.toLowerCase().replace(/[.!…]+$/, "").trim();
}

/** Epoch ms from the session file's `updatedAt` (ms number or ISO string), else null. */
function epochOf(updatedAt?: number | string | null): number | null {
  if (typeof updatedAt === "number") return Number.isFinite(updatedAt) ? updatedAt : null;
  const parsed = updatedAt ? Date.parse(updatedAt) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** Whether a reason last written at `updatedAt` is old enough to doubt. `now`
 *  is null until a client knows the clock (SSR renders no marker). */
export function isWaitStale(updatedAt?: number | string | null, now?: number | null): boolean {
  const written = epochOf(updatedAt);
  if (written === null || now == null) return false;
  return now - written > WAITING_STALE_MS;
}

/**
 * Turn one session's raw waitingFor into the wording every surface shows.
 * Unknown reasons stay generic and keep their raw text — never guessed into a
 * permission prompt, which is the only state `approve` may act on.
 */
export function classifyWaiting(s: {
  status?: string | null;
  waitingFor?: string | null;
  /** Session file `statusUpdatedAt`: when status and waitingFor last changed,
   *  which is exactly when the reason was written. Preferred over updatedAt. */
  statusUpdatedAt?: number | string | null;
  /** Session file `updatedAt`: the fallback where statusUpdatedAt is absent. */
  updatedAt?: number | string | null;
  /** Clock for the staleness check; omit it and nothing is marked stale. */
  now?: number | null;
  /** The question an idle session's last reply ended on (server-detected). */
  asksUser?: string | null;
}): WaitingState {
  // A real wait always wins; a question is only read off an idle session and
  // is never approvable: there is no prompt in the terminal to answer.
  if (asksUserQuestion(s)) {
    const raw = (s.asksUser || "").replace(/\s+/g, " ").trim();
    return { kind: "question", label: QUESTION_LABEL, raw, detail: raw, approvable: false, stale: false };
  }
  const raw = (s.waitingFor || "").replace(/\s+/g, " ").trim();
  const key = lookupKey(raw);
  // The text test alone, so wording does not depend on status; approvability does.
  const readsAsPermission = isPermissionPromptWaiting({ status: "waiting", waitingFor: raw });
  let matched: { kind: WaitingKind; label: string } = { kind: "other", label: GENERIC_LABEL };
  let phrase = "";
  if (readsAsPermission) {
    matched = { kind: "permission", label: PERMISSION_LABEL };
    phrase = PERMISSION_PHRASE;
  } else {
    for (const [known, wording] of KNOWN_REASONS) {
      if (!matchesPhrase(key, known)) continue;
      matched = wording;
      phrase = known;
      break;
    }
  }
  return {
    ...matched,
    raw,
    // Only the words the label does not already carry.
    detail: phrase && key === phrase ? "" : raw,
    approvable: readsAsPermission && (s.status ?? "waiting") === "waiting",
    stale: isWaitStale(s.statusUpdatedAt ?? s.updatedAt, s.now),
  };
}

/** The visible one-liner: the label, an unknown reason's own words, and the stale hint. */
export function waitingSummary(w: WaitingState, maxChars?: number): string {
  const head = w.detail ? `${w.label} · ${shortReason(w.detail, maxChars)}` : w.label;
  return w.stale ? `${head} ${STALE_MARKER}` : head;
}

/** The untruncated wording for titles, screen readers and CLI detail: always carries the raw reason. */
export function waitingFull(w: WaitingState): string {
  const head = w.raw && lookupKey(w.raw) !== lookupKey(w.label) ? `${w.label} · ${w.raw}` : w.label;
  return w.stale ? `${head} ${STALE_MARKER}` : head;
}
