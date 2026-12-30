/**
 * The text talk adds when it attaches images, and the marker that names one.
 * Client-safe: no node imports.
 */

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

/**
 * A message that ends with one attached image exactly as the chat page and
 * talk write it: the marker, then the Read instruction for that same path.
 * Undefined for anything else, so no words of the sender's are ever dropped.
 */
export function splitAttachedImage(message: string): { text: string; path: string } | undefined {
  const m = /\n\n\[image: ([^\]\n]+)\]\n\n([^\n]+)$/.exec(message);
  return m && m[2] === readInstruction([m[1]!]) ? { text: message.slice(0, m.index), path: m[1]! } : undefined;
}
