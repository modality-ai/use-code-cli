import { open, stat } from "node:fs/promises";
import { dismissReply, isDismissed } from "../stores/dismissed-question-store";

/**
 * REASON: Claude Code sets `waiting` only for blocking terminal prompts, so a plain-text question leaves
 * the session `idle` and unnoticed. This module finds that question in the transcript's tail. Only the
 * end of the reply counts, because missing a question is better than flagging every reply.
 */

/** REASON: A "?" inside a fenced code block is code, not a question, so the whole block is removed. */
const FENCE = /^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm;
const INLINE_CODE = /`[^`\n]*`/g;
const URL = /\b(?:https?|file|ftp):\/\/\S+|\bwww\.\S+/g;
/** REASON: A quoted "why?" or “why?” is someone else's question, so quoted spans on one line are matched. */
const QUOTED = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’/g;
const BLOCKQUOTE = /^ {0,3}>.*$/gm;
/**
 * INFO: A persona sign-off such as "- 🔮 JAMES" or "— Sarah Lee": an optional emoji, then a name of one to
 * three capitalized words. A short list item ("- Restart the servers") is content, not a signature.
 */
const SIGNATURE = /^(?=.{0,40}$)\s*[-–—]\s+(?:[^\p{L}\s]{1,4}\s*)?\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*){0,2}\s*$/u;
/** INFO: Some replies end with a Counter attribution line, such as "🔧 Template Used: none". */
const TEMPLATE_NOTE = /^\s*🔧\s*Template Used:/u;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
/** INFO: Markup that can follow the "?" at the end of a line, as in **bold?**, _x?_ or (x?). */
const TRAILING_MARKUP = /[\s*_~)\]]+$/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*(?:#{1,6}\s+(.+?)\s*#*|\*\*(.+?)\*\*\s*:?|__(.+?)__\s*:?)\s*$/;
/**
 * INFO: Wording of a heading that introduces things only the user can answer. "Action(s) needed" and
 * "action(s) required" count, but "no action(s) needed" does not.
 */
const ASK_HEADING = /\b(?:decisions?|questions?|need(?:s|ed)? from (?:you|the user)|needs? you|your (?:call|input|answer|choice)|to decide|please (?:confirm|choose|decide)|(?<!\bno\s+)actions?\s+(?:needed|required))\b/i;
/** INFO: A bold label with its text on the same line: "**Needed from you:** restart it" or "**Needed from you**: restart it". */
const INLINE_LABEL = /^ {0,3}\*\*([^*]+?)(?::\*\*|\*\*\s*:)\s*(\S.*)$/;
/** REASON: Narrower than ASK_HEADING, because an inline label has no list or "?" after it to confirm that it asks something. */
const ASK_LABEL = /\b(?:need(?:s|ed)? from (?:you|the user)|actions?\s+(?:needed|required))\b/i;
/** INFO: Matches labels such as "No action needed" and "Nothing needed from you". */
const NEGATED_LABEL = /\b(?:no|not|nothing|none)\b/i;
/** INFO: Matches label text that opens with "nothing right now", "none", "no action" or "n/a". */
const NOTHING_TO_DO = /^[^\p{L}\p{N}]*(?:nothing|none|no|not|n\/a)\b/iu;
const ATX_HEADING = /^ {0,3}#{1,6}\s/;
/** INFO: Characters. An ASK_HEADING section longer than this does not count as the reply's ending. */
const ASK_SECTION_CHARS = 1500;
const OFFER_VERB = "(?:work on|do|build|fix|tackle|start with)";
const OFFER_GERUND = "(?:working on|doing|building|fixing|tackling|starting with)";
const OFFER_WHEN = "(?: (?:today|next))?";

/**
 * REASON: A closing offer such as "What would you like to work on next?" or "Anything else?" blocks nothing,
 * so it does not need the user. The pattern must match the whole question, so that a real one containing
 * the same words ("Which file should I work on next: a or b?") still flags.
 */
const GENERIC_OFFER = new RegExp(
  "^(?:" +
    [
      `what (?:are|shall) we (?:${OFFER_GERUND}(?: or ${OFFER_GERUND})?|${OFFER_VERB})${OFFER_WHEN}`,
      `what should (?:i|we) (?:${OFFER_VERB})${OFFER_WHEN}`,
      `what (?:would|do) you (?:like|want) (?:me )?to (?:${OFFER_VERB})${OFFER_WHEN}`,
      `what(?:'s| is) (?:next|on your mind(?: today)?)`,
      `where should we start(?: today)?`,
      `anything else(?: you(?:'d| would) like me to do)?`,
      `how (?:can|may) i help(?: you)?`,
      `what can i do for you`,
      `let me know what you(?:'d| would) like(?: me to do)? next`,
    ].join("|") +
    ")[?.!]?$",
  "i",
);

function clean(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(FENCE, "")
    .replace(BLOCKQUOTE, "")
    // REASON: Inline code and quotes keep their words because the returned question shows them, but lose
    // their "?" because it never asks the user anything.
    .replace(INLINE_CODE, (m) => m.slice(1, -1).replace(/\?/g, ""))
    .replace(URL, "")
    .replace(QUOTED, (m) => m.replace(/\?/g, ""));
}

/** INFO: Trailing blank lines, horizontal rules, template attributions and one sign-off are dropped from the reply. */
function meaningfulLines(text: string): string[] {
  const lines = clean(text).split("\n");
  let signed = false;
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!;
    if (!last.trim() || RULE.test(last) || TEMPLATE_NOTE.test(last)) lines.pop();
    // REASON: At most one sign-off is removed, because several matching lines are a list of short items.
    else if (!signed && SIGNATURE.test(last)) {
      lines.pop();
      signed = true;
    } else break;
  }
  return lines;
}

/** INFO: Matches the label in "Question: X?" or "**Q:** X?", which is not part of what is asked. */
const QUESTION_LABEL = /^(?:question|q)\s*[:：]\s*[*_]*\s*/i;

/** INFO: `line` must end with "?", ignoring trailing markup. "- Done. **Ship it?**" gives "Ship it?". */
function questionOf(line: string): string {
  const body = line.replace(LIST_MARKER, "").replace(TRAILING_MARKUP, "").replace(/^[\s*_]+/, "");
  // REASON: ": " does not end a sentence here, because in "Which file next: a.ts or b.ts?" the part after
  // it means nothing alone.
  const inner = body.slice(0, -1);
  const cut = Math.max(inner.lastIndexOf(". "), inner.lastIndexOf("! "), inner.lastIndexOf("? "));
  const sentence = (cut >= 0 ? body.slice(cut + 2) : body).replace(/^[\s*_]+/, "");
  return sentence.replace(QUESTION_LABEL, "").trim();
}

function isGenericOffer(line: string): boolean {
  const body = line.replace(LIST_MARKER, "").replace(TRAILING_MARKUP, "").replace(/^[\s*_]+/, "").replace(/’/g, "'");
  const offer = body.endsWith("?") ? questionOf(body) : body;
  // REASON: "Should I ship it? Anything else?" ends with an offer but still holds a real question.
  const rest = body.slice(0, body.length - offer.length);
  return GENERIC_OFFER.test(offer) && !rest.includes("?");
}

/**
 * INFO: Returns "restart the server" for a last paragraph that opens "**Needed from you:** restart the server".
 * `raw` is the reply before cleaning, where a label quoted as inline code still has its backtick and so
 * is not taken for a real label.
 */
function labelledAsk(lines: string[], raw: string): string | null {
  let start = lines.length - 1;
  while (start > 0 && lines[start - 1]!.trim() && !ATX_HEADING.test(lines[start - 1]!)) start--;
  const m = INLINE_LABEL.exec(lines[start]!);
  if (!m) return null;
  const label = m[1]!;
  if (!ASK_LABEL.test(label) || NEGATED_LABEL.test(label) || NOTHING_TO_DO.test(m[2]!)) return null;
  if (!raw.split("\n").some((l) => l.trimStart().startsWith(`**${label}`))) return null;
  return m[2]!.replace(/\*\*/g, "").trim();
}

/**
 * INFO: A reply asks something when its last line ends with "?", when its last paragraph opens with an
 * ASK_LABEL, or when its last heading matches ASK_HEADING and a short section with a list or a "?" follows.
 * The result is the question, the label's text or the heading's title, in that order of preference.
 */
export function askedQuestion(reply: string | null | undefined): string | null {
  // REASON: Chinese and Japanese replies use a full-width "？", but every rule in this module matches only "?".
  const text = reply?.replace(/？/g, "?");
  if (!text || !text.includes("?") && !ASK_HEADING.test(text)) return null;
  const lines = meaningfulLines(text);
  // REASON: A real question can come right before a closing "what next" offer, so the offer is dropped first.
  if (lines.length > 0 && isGenericOffer(lines[lines.length - 1]!)) lines.pop();
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  if (lines.length === 0) return null;

  const last = lines[lines.length - 1]!.replace(TRAILING_MARKUP, "");
  if (last.endsWith("?")) {
    const q = questionOf(lines[lines.length - 1]!);
    if (q.length > 1) return q;
  }

  const labelled = labelledAsk(lines, text);
  if (labelled) return labelled;

  for (let i = lines.length - 1; i >= 0; i--) {
    const m = HEADING.exec(lines[i]!);
    if (!m) continue;
    const title = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!ASK_HEADING.test(title)) return null;
    const section = lines.slice(i + 1).filter((l) => l.trim());
    const body = section.join("\n");
    if (section.length === 0 || body.length > ASK_SECTION_CHARS) return null;
    const asks = section.some((l) => LIST_MARKER.test(l)) || body.includes("?");
    // REASON: The title is shown to the user as plain words, so a leading symbol ("❗ Action needed") is dropped.
    return asks ? title.replace(/[:*_]+$/, "").replace(/^[^\p{L}\p{N}]+/u, "").trim() : null;
  }
  return null;
}

/** INFO: Bytes (512 KiB). Only the newest transcript entries matter, and a final reply is far smaller than this. */
const TAIL_BYTES = 512 * 1024;

type Entry = {
  uuid?: string;
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { role?: string; content?: unknown };
};

interface FinalReply {
  text: string;
  /** INFO: The transcript entry's uuid. It names this one reply, so a later question has a different id. */
  id: string | null;
}

/**
 * INFO: `jsonl` is transcript text with one JSON entry per line, oldest first. The result is null when the
 * newest message is not a finished reply: an unanswered prompt (typed or sent by a peer), a tool call or
 * a tool result.
 */
function finalReply(jsonl: string): FinalReply | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]!.trim();
    if (!raw.startsWith("{")) continue;
    let e: Entry;
    try {
      e = JSON.parse(raw);
    } catch {
      continue; // REASON: A tail read can start mid-entry, so its first line may not parse.
    }
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === "user") return null; // INFO: Tool results are also stored as "user" entries.
    if (e.type !== "assistant") continue;
    const content = e.message?.content;
    const id = e.uuid ?? null;
    if (typeof content === "string") return { text: content, id };
    if (!Array.isArray(content)) continue;
    const blocks = content as Array<{ type?: string; text?: string }>;
    if (blocks.some((b) => b?.type === "tool_use")) return null;
    const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    if (text.trim()) return { text, id };
    // REASON: An entry without text can hold only thinking, so the search continues with older entries.
  }
  return null;
}

export function finalReplyText(jsonl: string): string | null {
  return finalReply(jsonl)?.text ?? null;
}

interface Asked {
  question: string | null;
  replyId: string | null;
}

const NOT_ASKED: Asked = { question: null, replyId: null };

const cache = new Map<string, Asked & { mtimeMs: number; size: number }>();
/** REASON: The cache gains an entry per transcript read, so it is cleared at this many; a rebuild costs one stat and one tail read each. */
const CACHE_MAX = 500;

/** INFO: Only tests call this. */
export function clearAskedQuestionCache(): void {
  cache.clear();
}

async function readTail(path: string, size: number): Promise<string> {
  const start = Math.max(0, size - TAIL_BYTES);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * REASON: The session list re-reads every transcript each SESSION_PEERS_TTL_MS, so results are cached by
 * path, mtime and size. An unchanged transcript then costs only a stat.
 */
async function readAsked(path: string | undefined | null): Promise<Asked> {
  if (!path) return NOT_ASKED;
  let st: { mtimeMs: number; size: number };
  try {
    st = await stat(path);
  } catch {
    return NOT_ASKED;
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let asked: Asked;
  try {
    const reply = finalReply(await readTail(path, st.size));
    asked = { question: askedQuestion(reply?.text), replyId: reply?.id ?? null };
  } catch {
    // REASON: A transcript that cannot be read counts as no question, so one bad file does not fail the caller. It is
    // not cached, because the read can succeed later while the mtime and size stay the same.
    return NOT_ASKED;
  }
  if (cache.size >= CACHE_MAX && !cache.has(path)) cache.clear();
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, ...asked });
  return asked;
}

/** INFO: The result is null when the turn asked nothing or the user marked the question "No reply needed". */
export async function readAskedQuestion(path: string | undefined | null): Promise<string | null> {
  const { question, replyId } = await readAsked(path);
  // REASON: Dismissal is checked outside the cache, because it does not change the transcript's mtime or size.
  return question && replyId && isDismissed(replyId) ? null : question;
}

/**
 * INFO: A dismissal covers one reply only, so the session's next question flags again. The result is the
 * dismissed question, or null when there was nothing to dismiss.
 */
export async function dismissAskedQuestion(path: string | undefined | null): Promise<string | null> {
  const { question, replyId } = await readAsked(path);
  if (!question || !replyId || isDismissed(replyId)) return null;
  await dismissReply(replyId);
  return question;
}
