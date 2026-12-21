/**
 * The text talk adds when it attaches images, and the page's test for whether
 * a recorded user turn is the typed text plus those attachments. Both sides
 * import this module so the wording cannot drift. Client-safe: no node imports.
 */
import { normalizeText } from "./output/format";

const READ_LINE_TAIL = /\s*Read the attached images? with the Read tool before answering:[^\n]*$/;
const MARKER = /\[image:[^\]\n]*\]/g;
/** Claude Code's placeholder for an image pasted into its terminal (the web page's upload path). */
const PASTED_IMAGE = /\[Image #\d+\]/g;
/** What a marker may have replaced: a typed path token, the typed marker itself, or nothing (an appended upload). */
const MARKER_SOURCE = String.raw`\s*(?:\[image:[^\]]*\]|\S+)?\s*`;

/**
 * An explicit `[image: <path>]` marker; the path may contain spaces. A fresh
 * instance per call: a shared /g regex carries lastIndex between callers.
 */
export function imageMarker(): RegExp {
  return /\[image:[ \t]*([^\]\n]*?)[ \t]*\]/g;
}

export function readInstruction(paths: string[]): string {
  const noun = paths.length === 1 ? "image" : "images";
  return `Read the attached ${noun} with the Read tool before answering: ${paths.join(", ")}`;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True when `recorded` is `typed` as delivered. Marker rewriting is allowed only
 * when it is evident: the send carried an upload, or talk appended its Read line.
 * Otherwise a text that merely shares a prefix must not count as a match.
 */
export function matchesSentText(typed: string, recorded: string, hadUpload: boolean): boolean {
  const want = normalizeText(typed);
  // The terminal send swaps an uploaded marker for a pasted path, so a typed marker evidences an upload too.
  const typedMarker = typed.search(MARKER) >= 0;
  // A pasted upload is recorded with Claude Code's `[Image #N]` in place of its path.
  const delivered = hadUpload || typedMarker ? recorded.replace(PASTED_IMAGE, "") : recorded;
  if (want === normalizeText(delivered)) return true;
  if (typedMarker && normalizeText(typed.replace(MARKER, "")) === normalizeText(delivered.replace(MARKER, ""))) return true;
  const body = delivered.replace(READ_LINE_TAIL, "");
  if (!hadUpload && body === delivered) return false;
  const pattern = normalizeText(body)
    .split(MARKER)
    .map((part) => escapeRegExp(part.trim()))
    .join(MARKER_SOURCE);
  return new RegExp(`^${pattern}$`).test(want);
}
