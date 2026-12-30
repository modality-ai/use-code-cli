import { lstatSync } from "node:fs";
import { basename } from "node:path";
import { splitAttachedImage } from "./image-attach-text";
import { isUploaded } from "./uploads";
import { readBashFileChanges, type FileChanges } from "./bash-file-changes";
import { cleanPrompt } from "./prompt";
import { classifySender, senderBody, type Sender, isCommandCaveat, isHumanSender, TYPED_MARK, typedInput } from "./message-sender";
import { colorDiffHtml, resolveEditStartLine } from "./output/color-diff";
import { preHtml } from "./output/format";
import { sanitizeHtml } from "./web/md-html";

export interface TranscriptTool {
  name: string;
  id?: string;
  input?: any;
  result?: string;
  resultHtml?: string;
  /** Bash only: the files the command changed (Claude Code's bashEditDiff).
   *  Small, so it stays in every payload. */
  fileChanges?: FileChanges;
  /** One diff body per fileChanges row (null without hunks). Heavy: stripped
   *  from payloads like resultHtml and fetched with the tool result. */
  fileDiffs?: (string | null)[];
}

export interface TranscriptEntry {
  role: string;
  text: string;
  html?: string;
  tools?: TranscriptTool[];
  thinking?: string;
  hasThinking?: boolean;
  /** The step was aborted: the text ends early and the rest was never
   *  generated (an interrupted turn keeps a partial answer, not a finished
   *  one). Nothing in the stored row says so, hence this flag. */
  truncated?: boolean;
  /** Who sent a user-role message: only kind "human" is the person ("You").
   *  Set on every user entry, so a later view (folding) needs no re-parse. */
  sender?: Sender;
  /** The web send id of a message the person sent from the chat page: the
   *  page created it, our own note recorded it, and Claude Code recorded it as
   *  the peer message's msg_id. Only on entries relabelled "human" that way. */
  sendId?: string;
  /** The one uploaded image the person sent with this message (file name in
   *  uploads); the text then leaves out what only stands for that image. */
  image?: string;
  /** The record of a slash command that ran; `text` is the command as typed. */
  command?: true;
  /** Stable-ish id: physical line index in the transcript file. Survives
   *  append-only growth (existing lines keep their positions); invalidates
   *  cleanly on rewrite/truncation. Used for lazy fetches instead of array
   *  index so a shifted transcript can't return the wrong entry. */
  id?: number;
}

/** Cap a tool result at display size; the full text remains on disk. */
const MAX_RESULT_CHARS = 20_000;
function trimResult(text: string): string {
  return text.length <= MAX_RESULT_CHARS
    ? text
    : text.slice(0, MAX_RESULT_CHARS) +
        `\n… truncated for display (${(text.length - MAX_RESULT_CHARS).toLocaleString()} more chars in the raw transcript)`;
}

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const MARKDOWN_INFO_RE = /^(md|markdown)$/i;

interface FenceFrame {
  char: string;
  len: number;
  info: string;
  start: number;
  close: number;
}

/**
 * Unwrap markdown wrappers around nested fences; lengthen other fences only
 * when their content contains a same-char fence that would end them early.
 */
function normalizeNestedFences(text: string): string {
  const lines = text.split("\n");
  const frames: FenceFrame[] = [];
  const outer: FenceFrame[] = [];
  let lastNestedClose = -1;

  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]!);
    if (!m) continue;
    const char = m[2]![0]!;
    const len = m[2]!.length;
    const info = m[3]!.trim();

    if (!frames.length) {
      const frame: FenceFrame = { char, len, info, start: i, close: -1 };
      frames.push(frame);
      outer.push(frame);
      continue;
    }
    const top = frames[frames.length - 1]!;
    if (char === top.char && len >= top.len && !info) {
      frames.pop();
      if (!frames.length) top.close = i;
      else lastNestedClose = i;
    } else if (info) {
      frames.push({ char, len, info, start: i, close: -1 });
    }
  }

  // An unclosed nested fence can consume the outer closer; if no later closer
  // exists, that line closes the outer frame too.
  if (frames.length === 1 && frames[0]!.close === -1 && lastNestedClose > frames[0]!.start) {
    frames[0]!.close = lastNestedClose;
  }

  const out = lines.slice();
  for (const frame of outer) {
    if (frame.close === -1) continue;
    let longest = 0;
    let hasNested = false;
    for (let i = frame.start + 1; i < frame.close; i++) {
      const m = FENCE_RE.exec(lines[i]!);
      if (!m) continue;
      hasNested = true;
      if (m[2]![0] === frame.char) longest = Math.max(longest, m[2]!.length);
    }
    if (MARKDOWN_INFO_RE.test(frame.info) && hasNested) {
      out[frame.start] = "";
      out[frame.close] = "";
      continue;
    }
    if (longest < frame.len) continue;
    const marker = frame.char.repeat(longest + 1);
    for (const line of [frame.start, frame.close]) {
      const m = FENCE_RE.exec(lines[line]!)!;
      out[line] = m[1] + marker + m[3];
    }
  }
  return out.join("\n");
}

/**
 * Render text as markdown HTML safely: markdown handles escaping per context
 * (code spans must show "<" as-is), then the output is sanitized so raw inline
 * HTML from the transcript can't swallow or execute when the client
 * innerHTMLs the payload.
 */
function mdHtml(text: string): string {
  return sanitizeHtml(Bun.markdown.html(normalizeNestedFences(text)));
}

/** Remove inline reasoning tags, keeping the visible text around them. */
function stripThinkTags(text: string): string {
  // Paired tags: remove the block, keep the surrounding text.
  let out = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  // Unclosed tag at the start (reasoning echoed with no closer): the real
  // message resumes after the block's terminating blank line — chop to
  // end-of-text only when nothing follows.
  const open = out.indexOf("<think>");
  if (open !== -1) {
    const tail = out.slice(open + 7);
    const nl = tail.search(/\n\s*\n/);
    out = out.slice(0, open) + (nl !== -1 ? tail.slice(nl) : "");
  } else {
    // Orphan closer: this line continues a think block whose opener is on an
    // earlier JSONL line. Everything before the closer is a partial fragment;
    // keep only what follows the tag.
    const close = out.indexOf("</think");
    if (close !== -1) {
      const gt = out.indexOf(">", close);
      out = gt === -1 ? "" : out.slice(gt + 1);
    }
  }
  return out.trim();
}

/**
 * Keep only the recap text from an away_summary body. Observed shapes: the
 * instruction preamble and the recap share one think block (closed or not,
 * with junk after a second blank line or after a misplaced closer), or an
 * early closer leaves the recap outside. The recap resumes after the block's
 * terminating blank line and stops at the next blank line; a block without
 * a blank line defers to the text outside the closer.
 */
function recapText(text: string): string {
  const OPEN_TAG = "<think>";
  const CLOSE_TAG = "</think>";
  const o = text.indexOf(OPEN_TAG);
  if (o === -1) return stripThinkTags(text);
  const c = text.indexOf(CLOSE_TAG, o + OPEN_TAG.length);
  const inner = c === -1 ? text.slice(o + OPEN_TAG.length) : text.slice(o + OPEN_TAG.length, c);
  const outer = c === -1 ? text.slice(0, o) : text.slice(c + CLOSE_TAG.length);
  const nl = inner.search(/\n\s*\n/);
  let recap = "";
  if (nl !== -1) {
    const rest = inner.slice(nl).replace(/^\s*\n/, "");
    const cut = rest.search(/\n\s*\n/);
    recap = (cut === -1 ? rest : rest.slice(0, cut)).trim();
  }
  return recap || outer.trim();
}

/** True when a message's content is only text and thinking blocks — no tools or other block types. */
function textsOrThinkingContent(content: unknown): boolean {
  if (typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  return content.every((b) => {
    const t = (b as { type?: unknown } | null)?.type;
    return t === "text" || t === "thinking";
  });
}

/** Collect a content block's chat text or native reasoning; other block types are ignored. */
function pushTextOrThinking(b: any, texts: string[], reasonings: string[]): void {
  if (b?.type === "text" && b.text) texts.push(b.text);
  if (b?.type === "thinking" && b.thinking) reasonings.push(b.thinking);
}

/**
 * True when an assistant row is a step that was aborted mid-stream: it has
 * text but no stop_reason, and usage says 0 output tokens even though text is
 * there. A normal tool-call row has stop_reason "tool_use", and a finished one
 * has a real stop_reason, so neither is flagged.
 */
function isAbortedStep(message: any): boolean {
  if (!message || message.stop_reason != null) return false;
  const content = message.content;
  const hasText =
    typeof content === "string"
      ? content.length > 0
      : Array.isArray(content) && content.some((b: any) => b?.type === "text" && b.text);
  if (!hasText) return false;
  return Number(message.usage?.output_tokens ?? 0) === 0;
}

/**
 * The note Claude Code records as its own meta user line after a pasted image
 * (`[Image: source: <path>]`). The turn itself already shows `[Image #N]`, so
 * the note is not a second message.
 */
const IMAGE_SOURCE_NOTE = /^(?:\[Image: source: [^\]\n]*\]\s*)+$/;

/** The path in a source note that names exactly one image. */
const ONE_IMAGE_SOURCE = /^\[Image: source: ([^\]\n]*)\]\s*$/;
/** Where a pasted image stands in the typed text. */
const IMAGE_PLACE = /\[Image #\d+\]/g;

/** The name to show an uploaded image by, or undefined when it is gone or not an upload. */
function uploadedImageName(path: string): string | undefined {
  try {
    return isUploaded(path) && lstatSync(path).isFile() ? basename(path) : undefined;
  } catch {
    return undefined;
  }
}

/** A typed message's image, from the note that follows it. */
function attachTypedImage(entry: TranscriptEntry | undefined, note: string): void {
  if (entry?.role !== "user" || entry.sender?.kind !== "human" || entry.html) return;
  const path = ONE_IMAGE_SOURCE.exec(note)?.[1];
  const image = path && uploadedImageName(path);
  if (!image || entry.text.match(IMAGE_PLACE)?.length !== 1) return;
  entry.image = image;
  entry.text = entry.text.replace(IMAGE_PLACE, "").trim();
}

/**
 * A message typed while the session was busy names its image in its own record:
 * the number it was pasted as, and its file. Only that number's place goes; any
 * other `[Image #N]` in the text is the person's own.
 */
function attachQueuedImage(entry: TranscriptEntry, queued: any): void {
  if (entry.sender?.kind !== "human" || entry.html) return;
  const { imagePasteIds: ids, inlinedImagePaths: paths } = queued;
  if (!Array.isArray(ids) || ids.length !== 1 || !Array.isArray(paths) || paths.length !== 1) return;
  const image = typeof paths[0] === "string" ? uploadedImageName(paths[0]) : undefined;
  const around = entry.text.split(`[Image #${ids[0]}]`);
  if (!image || around.length !== 2) return;
  entry.image = image;
  entry.text = around.join("").trim();
}

/** The plain text of a queued prompt: a string, or text blocks (an image's
 *  blocks carry no text and are left out). */
function queuedPromptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt.filter((b: any) => b?.type === "text").map((b: any) => b.text || "").join("\n");
}

/**
 * Ids that name one delivered message, so a message recorded twice (as a
 * queued prompt and as a prompt entry, or replayed) shows once. Text never
 * dedupes: two separate messages may well say the same thing.
 */
function messageKeys(obj: any): string[] {
  const a = obj?.type === "attachment" ? obj.attachment : null;
  const keys = [
    a?.source_uuid && `src:${a.source_uuid}`,
    a?.delivery_id && `dlv:${a.delivery_id}`,
    (a?.origin ?? obj?.origin)?.msg_id && `msg:${(a?.origin ?? obj?.origin).msg_id}`,
  ];
  return keys.filter((k): k is string => typeof k === "string");
}

/**
 * A prompt sent while the session was busy and absorbed into the running turn.
 * Claude Code records it as an attachment, never as a user entry, so without
 * this it never shows in the chat. `rendered` is the system-reminder wrapper
 * the model saw; the prompt itself is what was sent.
 */
function isQueuedPrompt(obj: any): boolean {
  const a = obj?.type === "attachment" ? obj.attachment : null;
  return a?.type === "queued_command" && (a.commandMode ?? "prompt") === "prompt" && !obj.isSidechain;
}

/**
 * One user-role entry: its sender read from the raw text (envelopes and all),
 * then the shown body with wrappers removed. Null when nothing is left to show.
 */
function userEntry(raw: string, meta: { origin?: any; isMeta?: boolean }, id: number): TranscriptEntry | null {
  const facts = { origin: meta.origin, isMeta: meta.isMeta, text: raw };
  if (isCommandCaveat(facts)) return null;
  const sender = classifySender(facts);
  const typed = isHumanSender(sender) ? typedInput(facts) : null;
  if (typed) return { role: "user", ...typed, sender, id };
  const text = senderBody(sender, cleanPrompt(raw));
  if (!text) return null;
  const hasBashTags = /<bash-(stdout|stderr)>/.test(text);
  return { role: "user", text, html: hasBashTags ? preHtml(text) : undefined, sender, id };
}

/**
 * What one read remembers for the next, so reading a file in batches gives
 * what one whole read gives. parseTranscript adds to these sets in place.
 */
export interface TranscriptMemory {
  /** Web send ids our own notes recorded (`promptHistoryOnly` + `webSendId`). */
  noted: Set<string>;
  /** The web send our own mark (TYPED_MARK) says was typed next, until it shows. */
  typed?: { id: string; command: boolean };
  /** Peer msg_ids already given a label: each id counts once. */
  used: Set<string>;
  /** Delivered-message keys already shown (see messageKeys). */
  shown: Set<string>;
  /** Set when a message that may be a noted web send carries no msg_id: this
   *  Claude Code (its version, if the record says) stopped recording it. */
  idMissing?: { version: string | undefined };
}

export const emptyTranscriptMemory = (): TranscriptMemory => ({ noted: new Set(), used: new Set(), shown: new Set() });

/** The web send id our own note carries: only a top-level string on a
 *  `promptHistoryOnly` line counts, never anything in message text. */
function notedSendId(obj: any): string | undefined {
  return obj?.promptHistoryOnly === true && typeof obj.webSendId === "string" && obj.webSendId ? obj.webSendId : undefined;
}

/**
 * Spots the day Claude Code no longer records msg_id: a web message can then
 * not be told from a peer's, and reads "Automated". Only a line that may be a
 * web send counts: a noted id is still open, and the sender has no name or
 * address, as the chat page's has none. Other sessions carry both; a
 * subagent's hand-back never has an id. Structured fields only.
 */
function checkMsgId(obj: any, origin: any, memory: TranscriptMemory): void {
  if (origin?.kind !== "peer" || origin.msg_id || origin.name || origin.senderTaskId) return;
  if (origin.from !== undefined && origin.from !== "unknown") return;
  if (![...memory.noted].some((id) => !memory.used.has(id))) return;
  const v = obj.version;
  memory.idMissing = { version: typeof v === "string" && /^[\w.+-]{1,40}$/.test(v) ? v : undefined };
}

/**
 * A peer message whose msg_id we noted is the person's own, sent from the
 * chat page over the socket: label it "human" and keep the id. The decision
 * reads only structured fields (origin.kind, origin.msg_id, the note), never
 * the wording, and each id is used once: the first peer line with an id
 * decides, so a replay or a note arriving later relabels nothing.
 */
function claimWebSend(entry: TranscriptEntry, origin: any, memory: TranscriptMemory): void {
  const id = origin?.kind === "peer" && typeof origin.msg_id === "string" && origin.msg_id ? origin.msg_id : undefined;
  if (!id || memory.used.has(id)) return;
  memory.used.add(id);
  // Marked, but the paste was refused and it went over the socket after all.
  if (memory.typed?.id === id) memory.typed = undefined;
  if (!memory.noted.has(id)) return;
  entry.sender = { kind: "human" };
  entry.sendId = id;
  const attached = splitAttachedImage(entry.text);
  const image = attached && uploadedImageName(attached.path);
  if (image) {
    entry.image = image;
    entry.text = attached.text;
  }
}

/**
 * The message the hold queue typed for the chat page: the first one the person
 * typed after our mark gets its send id, by order and never by wording. A
 * command's mark only takes a command's record; some commands leave none, and
 * then the mark must not take the message after it.
 */
function claimTypedSend(entry: TranscriptEntry, memory: TranscriptMemory): void {
  const mark = memory.typed;
  if (!mark || entry.sendId || !isHumanSender(entry.sender)) return;
  const matches = !!entry.command === mark.command;
  if (matches) entry.sendId = mark.id;
  if (matches || mark.command) memory.typed = undefined;
}

export function parseTranscript(lines: string[], memory: TranscriptMemory = emptyTranscriptMemory()): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const shownMessages = memory.shown;
  const seenBefore = (obj: any): boolean => {
    const keys = messageKeys(obj);
    const seen = keys.some((k) => shownMessages.has(k));
    for (const k of keys) shownMessages.add(k);
    return seen;
  };
  // map tool_use_id -> index in entries tools for attaching results
  const toolIndex = new Map<string, { entryIdx: number; toolIdx: number }>();

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.promptHistoryOnly) {
      // Our own note never renders; a web send id on it is remembered.
      const sendId = notedSendId(obj);
      if (sendId && obj.type === TYPED_MARK) memory.typed = { id: sendId, command: obj.command === true };
      else if (sendId) memory.noted.add(sendId);
      continue;
    }
    if (isQueuedPrompt(obj)) {
      // Shown like the same message would be had it arrived between turns: a
      // user entry, peer envelopes cleaned the same way (cleanPrompt).
      const a = obj.attachment;
      checkMsgId(obj, a.origin, memory);
      const entry = userEntry(queuedPromptText(a.prompt), { origin: a.origin, isMeta: a.isMeta }, lineIndex);
      if (entry && !seenBefore(obj)) {
        claimWebSend(entry, a.origin, memory);
        claimTypedSend(entry, memory);
        attachQueuedImage(entry, a);
        entries.push(entry);
      }
      continue;
    }
    if (obj.type === "user" && obj.message) {
      checkMsgId(obj, obj.origin, memory);
      const content = obj.message.content;
      if (Array.isArray(content) && content.some((b: any) => b?.type === "tool_result")) {
        for (const b of content) {
          if (b?.type === "tool_result") {
            const id = b.tool_use_id;
            const resText = typeof b.content === "string" ? b.content : (Array.isArray(b.content) ? b.content.map((x: any) => x?.text || "").join("\n") : "");
            const ref = toolIndex.get(id);
            if (ref) {
              const e = entries[ref.entryIdx]!;
              if (e.tools && e.tools[ref.toolIdx]) {
                // Cap display size: one huge result rendered as a fold can
                // lock a tab (a 50k-line open <pre> freezes layout outright).
                // The full text stays in the raw transcript on disk.
                const shown = trimResult(resText);
                const toolObj = (e.tools[ref.toolIdx] as any);
                toolObj.result = shown;
                const tname = String(toolObj.name || "").toLowerCase();
                if (tname === "edit") {
                  const fp = toolObj.input?.file_path || toolObj.input?.path;
                  const resolved = resolveEditStartLine(fp, toolObj.input?.old_string ?? "", toolObj.input?.new_string ?? "");
                  toolObj.resultHtml = colorDiffHtml(toolObj.input?.old_string ?? "", toolObj.input?.new_string ?? "", {
                    filePath: fp, lineNumbers: true,
                    oldStartLine: resolved.oldStartLine, newStartLine: resolved.newStartLine,
                    markApproximate: resolved.confidence !== "exact",
                  });
                } else if (tname === "write") {
                  toolObj.resultHtml = colorDiffHtml("", toolObj.input?.content ?? "", { filePath: toolObj.input?.file_path || toolObj.input?.path, lineNumbers: true, oldStartLine: 1, newStartLine: 1 });
                } else if (tname === "read") {
                  const fp = toolObj.input?.file_path || toolObj.input?.path;
                  // Read results already carry their own (offset-aware) line
                  // numbers, so suppress color-diff's counter and render them
                  // as neutral context lines (identical old/new, no +/-).
                  toolObj.resultHtml = shown ? colorDiffHtml(shown, shown, { filePath: fp, lineNumbers: false }) : undefined;
                } else if (tname === "bash") {
                  toolObj.resultHtml = shown ? preHtml(shown) : undefined;
                  // The line's toolUseResult belongs to its one tool result;
                  // with several on a line it cannot be told whose it is.
                  const record = obj.toolUseResult?.bashEditDiff;
                  const single = content.filter((x: any) => x?.type === "tool_result").length === 1;
                  const changes = record && single ? readBashFileChanges(record, typeof obj.cwd === "string" ? obj.cwd : undefined) : null;
                  if (changes) {
                    toolObj.fileChanges = changes.changes;
                    toolObj.fileDiffs = changes.diffs;
                  }
                } else {
                  toolObj.resultHtml = shown ? mdHtml(shown) : undefined;
                }
              }
            }
          }
        }
        // also capture any text
        const raw = Array.isArray(content)
          ? content.filter((b: any) => b && b.type === "text").map((b: any) => b.text || "").join("\n")
          : "";
        const entry = userEntry(raw, obj, lineIndex);
        if (entry) {
          claimWebSend(entry, obj.origin, memory);
          claimTypedSend(entry, memory);
          entries.push(entry);
        }
      } else {
        let text = "";
        if (typeof content === "string") text = content;
        else if (Array.isArray(content)) {
          text = content.filter((b: any) => b && b.type === "text").map((b: any) => b.text || "").join("\n");
        }
        if (obj.isMeta && IMAGE_SOURCE_NOTE.test(cleanPrompt(text))) {
          attachTypedImage(entries.at(-1), cleanPrompt(text));
          continue;
        }
        const entry = userEntry(text, obj, lineIndex);
        if (entry && !seenBefore(obj)) {
          claimWebSend(entry, obj.origin, memory);
          claimTypedSend(entry, memory);
          entries.push(entry);
        }
      }
    } else if (obj.type === "assistant" && obj.message) {
      const content = obj.message.content;
      const texts: string[] = [];
      // Native reasoning blocks (Claude API shape: {type: "thinking", thinking,
      // signature}) are kept apart from texts: they are reasoning, never chat
      // text, and must not run through the <think> tag extraction below.
      const reasonings: string[] = [];
      const tools: { name: string; id?: string; input?: any }[] = [];
      if (Array.isArray(content)) {
        for (const b of content) {
          pushTextOrThinking(b, texts, reasonings);
          if (b?.type === "tool_use") {
            const idx = tools.length;
            const toolObj: any = { name: b.name || "tool", id: b.id, input: b.input };
            const tname = String(toolObj.name || "").toLowerCase();
            if (tname === "edit") {
              const fp = toolObj.input?.file_path || toolObj.input?.path;
              const resolved = resolveEditStartLine(fp, toolObj.input?.old_string ?? "", toolObj.input?.new_string ?? "");
              toolObj.resultHtml = colorDiffHtml(toolObj.input?.old_string ?? "", toolObj.input?.new_string ?? "", {
                filePath: fp, lineNumbers: true,
                oldStartLine: resolved.oldStartLine, newStartLine: resolved.newStartLine,
                markApproximate: resolved.confidence !== "exact",
              });
            } else if (tname === "write") {
              toolObj.resultHtml = colorDiffHtml("", toolObj.input?.content ?? "", { filePath: toolObj.input?.file_path || toolObj.input?.path, lineNumbers: true, oldStartLine: 1, newStartLine: 1 });
            }
            tools.push(toolObj);
            if (b.id) {
              // record placeholder; entry not pushed yet
              toolIndex.set(b.id, { entryIdx: entries.length, toolIdx: idx });
            }
          }
        }
      } else if (typeof content === "string") {
        texts.push(content);
      }
      // Gateway transcripts can persist one assistant message as several
      // consecutive JSONL lines sharing message.id: reasoning is streamed in
      // chunks, sometimes as text-only lines and sometimes as native thinking
      // blocks, with empty thinking blocks in between. Join them before
      // extracting thinking so a think block split across line boundaries is
      // still detected. Stop at tools, other roles, or a different message id;
      // keep the first line's id.
      const entryId = lineIndex;
      const msgId = obj.message.id;
      if (typeof msgId === "string" && msgId && textsOrThinkingContent(content)) {
        let j = lineIndex + 1;
        while (j < lines.length) {
          let next: any;
          try {
            next = JSON.parse(lines[j]!);
          } catch {
            break;
          }
          if (
            next?.promptHistoryOnly ||
            next?.type !== "assistant" ||
            next?.message?.id !== msgId ||
            !textsOrThinkingContent(next.message.content)
          ) {
            break;
          }
          const nextContent = next.message.content;
          if (typeof nextContent === "string") texts.push(nextContent);
          else for (const b of nextContent) pushTextOrThinking(b, texts, reasonings);
          lineIndex = j;
          j++;
        }
      }
      const joined = texts.join("\n");
      const thinkMatches = [...joined.matchAll(/<think>([\s\S]*?)<\/think>/g)];
      // Tagged reasoning from texts first, then native thinking blocks.
      const thinkingParts = [
        ...thinkMatches.map((m) => m[1]!),
        ...reasonings.map((r) => r.trim()),
      ].filter(Boolean);
      const thinking = thinkingParts.length ? thinkingParts.join("\n") : undefined;
      const text = stripThinkTags(joined);
      // An aborted step is stored with stop_reason null and output_tokens 0:
      // nothing in the row says it ended early, so mark it where we render it.
      const truncated = isAbortedStep(obj.message);
      if (text || tools.length || thinking) {
        // Markdown only for display; text stays the plain fallback.
        entries.push({
          role: "assistant",
          text,
          html: text ? mdHtml(text) : undefined,
          tools: tools.length ? tools : undefined,
          thinking,
          hasThinking: !!thinking,
          ...(truncated && { truncated }),
          id: entryId,
        });
      }
    } else if (obj.type === "system" && obj.subtype === "away_summary") {
      const content = typeof obj.content === "string" ? obj.content : "";
      // Strip internal reasoning tags, keep the recap text
      const cleaned = recapText(content);
      if (cleaned) {
        entries.push({ role: "system", text: cleaned, id: lineIndex });
      }
    }
  }

  return entries;
}
