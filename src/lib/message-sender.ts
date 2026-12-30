/**
 * Who sent a user-role transcript message. Claude Code records the person's
 * prompts, peer sessions' messages, automated status reports, check-ins and
 * background-task notices all as user messages; only the person's own are
 * "You" in the chat. Client-safe: no node imports (the chat page reads the
 * labels, the parser decides the kind).
 */

export type SenderKind = "human" | "peer" | "status" | "checkin" | "task" | "output" | "interrupt" | "automated";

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

/**
 * What Claude Code writes under the person's name without a message of theirs:
 * a command's output, and the mark an interrupt leaves. These records carry no
 * origin, unlike a typed prompt, but neither do prompts of older versions, so
 * the WHOLE text must be such a record: a prompt that mentions one stays theirs.
 */
const OUTPUT_TAG = /<((?:local-command|bash)-(?:stdout|stderr))>/y;
const INTERRUPT_MARK = /^\s*\[Request interrupted by user[^\]\n]*\]\s*$/;

const INPUT_TAG = /<(command-(?:name|message|args))>/y;
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const BASH_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/;
const CAVEAT = /^\s*<local-command-caveat>[\s\S]*<\/local-command-caveat>\s*$/;

/**
 * Whether the whole text is one or more `<tag>…</tag>` records and nothing
 * else. A scan and not one regex: a lazy body inside a repeat backtracks
 * exponentially on repeated tags, and one such message would hang the server.
 * A closing tag inside a body ends it only when a record or the end follows.
 */
function isOnlyRecords(text: string, openTag: RegExp): boolean {
  const tagAt = (at: number): string | undefined => {
    openTag.lastIndex = at;
    return openTag.exec(text)?.[1];
  };
  const skipSpace = (at: number): number => {
    while (at < text.length && /\s/.test(text[at]!)) at++;
    return at;
  };

  let at = skipSpace(0);
  let tag = tagAt(at);
  while (tag) {
    const close = `</${tag}>`;
    const end = text.indexOf(close, at);
    if (end < 0) return false;
    at = skipSpace(end + close.length);
    if (at === text.length) return true;
    tag = tagAt(at) ?? tag;
  }
  return false;
}

/**
 * What the person typed, where Claude Code recorded it as tags: "/clear" for a
 * slash command (`command` is set), "!pwd" for a shell line. Null for anything
 * else: like the records above, only a whole such record without an origin
 * counts, so text that mentions a tag is left alone.
 */
export function typedInput(m: SenderInput): { text: string; command?: true } | null {
  if (m.origin?.kind !== undefined) return null;
  const text = String(m.text ?? "");
  const bash = BASH_INPUT.exec(text);
  if (bash) return { text: `!${bash[1]!.trim()}` };
  if (!isOnlyRecords(text, INPUT_TAG)) return null;
  const name = COMMAND_NAME.exec(text)?.[1]?.trim();
  if (!name) return null;
  const args = COMMAND_ARGS.exec(text)?.[1]?.trim();
  return { text: (name.startsWith("/") ? name : `/${name}`) + (args ? ` ${args}` : ""), command: true };
}

/** The type of our own transcript line that says: the person's next typed message is this web send (appendTypedMark). */
export const TYPED_MARK = "web-send-typed";

/** The note Claude Code leaves for the model before a local command's records: nobody's message. */
export const isCommandCaveat = (m: SenderInput): boolean => !!m.isMeta && CAVEAT.test(String(m.text ?? ""));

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
  if (kind === undefined) {
    if (isOnlyRecords(text, OUTPUT_TAG)) return { kind: "output" };
    if (INTERRUPT_MARK.test(text)) return { kind: "interrupt" };
  }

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
    case "output":
      return "⚙ Command output";
    case "interrupt":
      return "⏹ Interrupted";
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
  // Bash output keeps its tags: they choose how it is rendered (preHtml).
  if (s.kind === "output") return text.replace(/<\/?local-command-(?:stdout|stderr)>/g, "").trim();
  let out = text.replace(/<\/?agent-message[^>]*>/g, "");
  if (s.kind === "task") {
    out = out
      .replace(/<\/?task-notification>/g, "")
      .replace(/^\s*<([a-z][\w-]*)>([\s\S]*?)<\/\1>\s*$/gm, (_, tag: string, value: string) => `${tag}: ${value.trim()}`);
  }
  return out.trim();
}
