/**
 * Who sent a user-role transcript message. Claude Code records the person's
 * prompts, peer sessions' messages, automated status reports, check-ins and
 * background-task notices all as user messages; only the person's own are
 * "You" in the chat. Client-safe: no node imports (the chat page reads the
 * labels, the parser decides the kind).
 */

export type SenderKind = "human" | "peer" | "status" | "checkin" | "task" | "automated";

export interface Sender {
  kind: SenderKind;
  /** The sending session's name, where the message says it. */
  name?: string;
  /** A one-line summary (a background task's own summary). */
  summary?: string;
}

/** The raw facts one message carries; text is as recorded (envelopes included). */
export interface SenderInput {
  /** `origin` of a user entry, or `attachment.origin` of a queued prompt. */
  origin?: { kind?: unknown; name?: unknown } | null;
  isMeta?: boolean | null;
  text: string;
}

const PEER_ENVELOPE = /<cross-session-message\b([^>]*)>/;
const FROM_NAME = /\bfrom-name="([^"]*)"/;
const PEER_PREFIX = /^\s*Another Claude session sent a message:/;
const AGENT_ENVELOPE = /<agent-message\b[^>]*>/;
const TASK_ENVELOPE = /^\s*<task-notification>/;
const TASK_SUMMARY = /<summary>([\s\S]*?)<\/summary>/;
/** Wording-based kinds: peers send these with no structured field telling them apart. */
const STATUS_REPORT = /^\s*\[Automated status report\]/;
const STATUS_AGENT = /^\s*\[Automated status report\]\s*Agent\s+"([^"]+)"/;
const CHECK_IN = /^\s*Hourly check-in\b/;
const CONTINUATION = /^\s*This session is being continued from a previous conversation/;

/** Envelopes and boilerplate stripped, for the wording tests. */
function bodyOf(text: string): string {
  return text
    .replace(PEER_PREFIX, "")
    .replace(/<\/?cross-session-message[^>]*>/g, "")
    .trim();
}

const nameOf = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v.trim() : "";
  return s || undefined;
};

/**
 * The sender of one message. Structured fields first (origin.kind, the peer
 * envelope's from-name, the task-notification tag); wording only where a peer
 * sends automated text with nothing else to tell it apart.
 */
export function classifySender(m: SenderInput): Sender {
  const kind = typeof m.origin?.kind === "string" ? m.origin.kind : undefined;
  const text = String(m.text ?? "");
  if (kind === "human") return { kind: "human" };

  if (kind === "task-notification" || TASK_ENVELOPE.test(text)) {
    const summary = nameOf(TASK_SUMMARY.exec(text)?.[1]?.replace(/\s+/g, " "));
    return summary ? { kind: "task", summary } : { kind: "task" };
  }

  const body = bodyOf(text);
  if (STATUS_REPORT.test(body)) {
    const name = nameOf(STATUS_AGENT.exec(body)?.[1]);
    return name ? { kind: "status", name } : { kind: "status" };
  }
  if (CHECK_IN.test(body)) return { kind: "checkin" };

  const envelope = PEER_ENVELOPE.exec(text);
  const name = nameOf(envelope ? FROM_NAME.exec(envelope[1] ?? "")?.[1] : undefined) ?? (kind === "peer" ? nameOf(m.origin?.name) : undefined);
  if (name) return { kind: "peer", name };

  const automated =
    kind !== undefined ||
    !!m.isMeta ||
    !!envelope ||
    PEER_PREFIX.test(text) ||
    AGENT_ENVELOPE.test(text) ||
    CONTINUATION.test(text);
  return automated ? { kind: "automated" } : { kind: "human" };
}

/** Only the person's own messages; an entry without a sender predates this and is theirs. */
export function isHumanSender(s?: Sender | null): boolean {
  return !s || s.kind === "human";
}

const HEADER_DETAIL_CHARS = 120;
function short(s: string): string {
  return s.length <= HEADER_DETAIL_CHARS ? s : s.slice(0, HEADER_DETAIL_CHARS - 1).trimEnd() + "…";
}

/** The header a user-role message shows in the chat. */
export function senderLabel(s?: Sender | null): string {
  if (isHumanSender(s)) return "❯ You";
  const tail = (detail?: string) => (detail ? ` · ${short(detail)}` : "");
  switch (s!.kind) {
    case "peer":
      return `📨 From ${s!.name}`;
    case "status":
      return `⚙ Status report${tail(s!.name)}`;
    case "checkin":
      return `⏱ Check-in${tail(s!.name)}`;
    case "task":
      return `⏱ Background task${tail(s!.summary)}`;
    default:
      return "🤖 Automated";
  }
}

/**
 * The body shown under a non-human header: wrapper tags removed, every word
 * kept. A task notice's `<tag>value</tag>` lines read as `tag: value`.
 */
export function senderBody(s: Sender, text: string): string {
  if (s.kind === "human") return text;
  let out = text.replace(/<\/?agent-message[^>]*>/g, "");
  if (s.kind === "task") {
    out = out
      .replace(/<\/?task-notification>/g, "")
      .replace(/^\s*<([a-z][\w-]*)>([\s\S]*?)<\/\1>\s*$/gm, (_, tag: string, value: string) => `${tag}: ${value.trim()}`);
  }
  return out.trim();
}
