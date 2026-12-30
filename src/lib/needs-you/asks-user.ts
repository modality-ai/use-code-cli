import { open, stat } from "node:fs/promises";

/**
 * "Asked you a question": an idle session whose last reply ends by asking the
 * user something. Claude Code only sets `waiting` for blocking terminal
 * prompts, so a plain-text question leaves the session `idle` and nobody sees
 * it needs them. This module finds that question, server-side, from the tail
 * of the transcript.
 *
 * Conservative on purpose: a missed question is better than flagging every
 * reply. Only the very end of the reply counts, never a question mid-text.
 */

/** Fenced code blocks: their "?" are code, not questions. */
const FENCE = /^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm;
const INLINE_CODE = /`[^`\n]*`/g;
const URL = /\b(?:https?|file|ftp):\/\/\S+|\bwww\.\S+/g;
/** A quoted span on one line: "why?" or “why?” is someone else's question. */
const QUOTED = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’/g;
const BLOCKQUOTE = /^ {0,3}>.*$/gm;
/**
 * A persona sign-off such as "- 🔮 JAMES" or "— Sarah Lee": an optional emoji,
 * then a name of one to three capitalized words. A short list item ("- Restart
 * the servers") is content, not a signature.
 */
const SIGNATURE = /^(?=.{0,40}$)\s*[-–—]\s+(?:[^\p{L}\s]{1,4}\s*)?\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*){0,2}\s*$/u;
/** A Counter template attribution line that some replies end with. */
const TEMPLATE_NOTE = /^\s*🔧\s*Template Used:/u;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
/** Markup that may wrap the end of a line: **bold?**, _x?_, (x?), etc. */
const TRAILING_MARKUP = /[\s*_~)\]]+$/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*(?:#{1,6}\s+(.+?)\s*#*|\*\*(.+?)\*\*\s*:?|__(.+?)__\s*:?)\s*$/;
/**
 * A heading that introduces things only the user can answer. "Action(s)
 * needed / required" counts too, but never "no action(s) needed".
 */
const ASK_HEADING = /\b(?:decisions?|questions?|need(?:s|ed)? from (?:you|the user)|needs? you|your (?:call|input|answer|choice)|to decide|please (?:confirm|choose|decide)|(?<!\bno\s+)actions?\s+(?:needed|required))\b/i;
/** A bold label with its text on the same line: "**Needed from you:** restart it" (or "**…**: …"). */
const INLINE_LABEL = /^ {0,3}\*\*([^*]+?)(?::\*\*|\*\*\s*:)\s*(\S.*)$/;
/** The labels that ask the user to act. Narrower than ASK_HEADING: no list or "?" backs them up. */
const ASK_LABEL = /\b(?:need(?:s|ed)? from (?:you|the user)|actions?\s+(?:needed|required))\b/i;
/** "No action needed", "Nothing needed from you". */
const NEGATED_LABEL = /\b(?:no|not|nothing|none)\b/i;
/** Text that says there is nothing to do: "nothing right now", "none", "no action", "n/a". */
const NOTHING_TO_DO = /^[^\p{L}\p{N}]*(?:nothing|none|no|not|n\/a)\b/iu;
const ATX_HEADING = /^ {0,3}#{1,6}\s/;
/** How much text may follow such a heading for it to count as the reply's ending. */
const ASK_SECTION_CHARS = 1500;
/** Open-ended task verbs and gerunds shared by the "what next" offer forms below. */
const OFFER_VERB = "(?:work on|do|build|fix|tackle|start with)";
const OFFER_GERUND = "(?:working on|doing|building|fixing|tackling|starting with)";
/** Optional time tail on a "what next" offer. */
const OFFER_WHEN = "(?: (?:today|next))?";

/**
 * An open-ended "what next" offer that many replies close with ("What would
 * you like to work on next?", "What are we building today?", "Anything else?").
 * It asks for nothing the session is blocked on, so a reply ending with one
 * does not need the user. Matched against the whole question, case-insensitive:
 * a real question that only contains these words ("Which file should I work on
 * next: a or b?") still flags.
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
    // Code and quotes keep their words (the question's detail reads them) but
    // lose their "?", which are never a question to the user.
    .replace(INLINE_CODE, (m) => m.slice(1, -1).replace(/\?/g, ""))
    .replace(URL, "")
    .replace(QUOTED, (m) => m.replace(/\?/g, ""));
}

/** The reply's lines without trailing blank lines, rules and a sign-off. */
function meaningfulLines(text: string): string[] {
  const lines = clean(text).split("\n");
  let signed = false;
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!;
    if (!last.trim() || RULE.test(last) || TEMPLATE_NOTE.test(last)) lines.pop();
    // At most one sign-off: a list of short items is not a signature.
    else if (!signed && SIGNATURE.test(last)) {
      lines.pop();
      signed = true;
    } else break;
  }
  return lines;
}

/** A label in front of a question ("Question: X?", "**Q:** X?"): not part of what is asked. */
const QUESTION_LABEL = /^(?:question|q)\s*[:：]\s*[*_]*\s*/i;

/** The last sentence of a line that ends with "?", list marker, markup and a "Question:" label removed. */
function questionOf(line: string): string {
  const body = line.replace(LIST_MARKER, "").replace(TRAILING_MARKUP, "").replace(/^[\s*_]+/, "");
  // The last sentence: after the last ". ", "! " or "? " before the final "?".
  // Not ": ": in "Which file next: a.ts or b.ts?" the part after it means nothing alone.
  const inner = body.slice(0, -1);
  const cut = Math.max(inner.lastIndexOf(". "), inner.lastIndexOf("! "), inner.lastIndexOf("? "));
  const sentence = (cut >= 0 ? body.slice(cut + 2) : body).replace(/^[\s*_]+/, "");
  return sentence.replace(QUESTION_LABEL, "").trim();
}

/** Whether a line is only a generic "what next" offer (see GENERIC_OFFER). */
function isGenericOffer(line: string): boolean {
  const body = line.replace(LIST_MARKER, "").replace(TRAILING_MARKUP, "").replace(/^[\s*_]+/, "").replace(/’/g, "'");
  const offer = body.endsWith("?") ? questionOf(body) : body;
  // "Should I ship it? Anything else?" still holds a real question.
  const rest = body.slice(0, body.length - offer.length);
  return GENERIC_OFFER.test(offer) && !rest.includes("?");
}

/**
 * What the reply's last paragraph asks for when it opens with an ask label
 * ("**Needed from you:** restart the server"), or null. `raw` is the reply
 * before cleaning, where a label quoted as inline code still has its backtick.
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
 * The question a reply ends by asking the user, or null.
 *
 * Flags only when, after code, quotes and URLs are removed:
 *  1. the reply's last line (a paragraph's or a list's last line, sign-off
 *     and a generic "what next" offer ignored) ends with "?"; or
 *  2. the last paragraph opens with a bold ask label and its text
 *     ("**Needed from you:** restart the server"), unless it says "nothing"; or
 *  3. the last heading is a decisions/questions heading, little text follows
 *     it, and that text is a list or holds a "?".
 */
export function askedQuestion(reply: string | null | undefined): string | null {
  // A full-width "？" (Chinese, Japanese) is the same mark; every rule below only knows "?".
  const text = reply?.replace(/？/g, "?");
  if (!text || !text.includes("?") && !ASK_HEADING.test(text)) return null;
  const lines = meaningfulLines(text);
  // A closing "what next" offer is not the ending that counts: what comes before it is.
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
    // The detail reads as words: a leading emoji or symbol ("❗ Action needed") is dropped.
    return asks ? title.replace(/[:*_]+$/, "").replace(/^[^\p{L}\p{N}]+/u, "").trim() : null;
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* Transcript tail                                                           */
/* ------------------------------------------------------------------------ */

/** Only the newest entries matter; a final reply is far smaller than this. */
const TAIL_BYTES = 512 * 1024;

type Entry = {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { role?: string; content?: unknown };
};

/**
 * The text of the reply a finished turn ended with, from transcript JSONL, or
 * null when the newest message is anything else: a prompt (typed, or sent by
 * a peer) that has not been answered yet, a tool call or its result.
 */
export function finalReplyText(jsonl: string): string | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]!.trim();
    if (!raw.startsWith("{")) continue;
    let e: Entry;
    try {
      e = JSON.parse(raw);
    } catch {
      continue; // The first line of a tail read is cut mid-entry.
    }
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === "user") return null; // A new prompt (or a tool result) came after.
    if (e.type !== "assistant") continue;
    const content = e.message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) continue;
    const blocks = content as Array<{ type?: string; text?: string }>;
    if (blocks.some((b) => b?.type === "tool_use")) return null;
    const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    if (text.trim()) return text;
    // A thinking-only entry precedes the text; keep walking back.
  }
  return null;
}

const cache = new Map<string, { mtimeMs: number; size: number; question: string | null }>();
/** One entry per transcript ever read: dropped wholesale past this, rebuilt by a stat + tail read. */
const CACHE_MAX = 500;

/** Drop the cache (tests). */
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
 * The question an ended turn asked, read from the transcript's tail. Cached by
 * path + mtime + size, so the peers refresh (every SESSION_PEERS_TTL_MS) costs
 * a stat while the transcript is unchanged.
 */
export async function readAskedQuestion(path: string | undefined | null): Promise<string | null> {
  if (!path) return null;
  let st: { mtimeMs: number; size: number };
  try {
    st = await stat(path);
  } catch {
    return null;
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.question;
  let question: string | null = null;
  try {
    question = askedQuestion(finalReplyText(await readTail(path, st.size)));
  } catch {
    // Unreadable tail: no question.
  }
  if (cache.size >= CACHE_MAX && !cache.has(path)) cache.clear();
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, question });
  return question;
}
