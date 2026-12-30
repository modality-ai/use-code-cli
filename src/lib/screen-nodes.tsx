import type { ReactNode } from "react";
import { isWideChar } from "./wide-char";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Zero-width parts must not widen a cluster: combining marks, ZWJ, and
// variation selectors are absorbed by the glyph they follow.
function isZeroWidthGlyph(ch: string): boolean {
  if (/^\p{M}$/u.test(ch)) return true;
  const codePoint = ch.codePointAt(0);
  return codePoint === 0x200d || codePoint === 0xfe0e || codePoint === 0xfe0f;
}

function graphemeWidth(cluster: string): number {
  let width = 0;
  for (const ch of cluster) {
    if (isZeroWidthGlyph(ch)) continue;
    width += isWideChar(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return width;
}

/**
 * Render terminal text so each wide (2-cell) glyph reserves a 2ch box.
 * Without this the browser draws CJK/emoji at ~1em while the terminal reserved
 * two cells, so every following column drifts by the shortfall.
 *
 * Iterating clusters keeps emoji ZWJ sequences, flags, and base+combining-mark
 * pairs in one cell box; splitting per code point would tear the glyph apart.
 */
export function renderScreenNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let run = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (graphemeWidth(segment) >= 2) {
      if (run) {
        nodes.push(run);
        run = "";
      }
      nodes.push(
        <span key={nodes.length} className="inline-block w-[2ch] text-center">
          {segment}
        </span>,
      );
    } else {
      run += segment;
    }
  }
  if (run) nodes.push(run);
  return nodes;
}
