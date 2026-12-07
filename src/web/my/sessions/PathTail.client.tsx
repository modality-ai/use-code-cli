import React, { useEffect, useRef, useState } from "react";
import { shortenPath } from "../../../lib/shorten-path";

// Below this many characters the shortened tail stops being recognizable
// ("…/e-c"), so the display falls back to the final segment instead.
const MIN_TAIL_CHARS = 12;
// Fallback glyph width for when nothing can be measured (SSR, no canvas):
// the font-code size is 12px (text-xs), ~0.6em per glyph.
const PATH_CHAR_WIDTH_PX = 7.2;

function estimatePathChars(widthPx: number, charWidthPx = PATH_CHAR_WIDTH_PX): number {
  if (!widthPx || widthPx <= 0) return 0;
  const charWidth = charWidthPx > 0 ? charWidthPx : PATH_CHAR_WIDTH_PX;
  return Math.max(1, Math.floor(widthPx / charWidth));
}

/**
 * Real advance width of one character in the element's actual font, measured
 * with a canvas once per resize (never per character). Returns 0 when there is
 * nothing to measure with (no canvas, SSR), so callers fall back to the
 * PATH_CHAR_WIDTH_PX estimate.
 */
export function measureCharWidth(el: HTMLElement | null): number {
  if (!el || typeof window === "undefined") return 0;
  const style = window.getComputedStyle?.(el);
  if (!style) return 0;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return 0;
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  // A wide sample averages out kerning/hinting noise for a monospace face.
  const sample = "M".repeat(32);
  const width = ctx.measureText(sample).width / sample.length;
  return width > 0 && Number.isFinite(width) ? width : 0;
}

/** Visible path text: full path until measured, then a readable tail. */
function displayPath(path: string, maxChars: number): string {
  if (!path) return "-";
  // 0 = not measured yet: show the full path so SSR never flashes a wrong tail.
  if (maxChars <= 0) return path;
  if (maxChars >= MIN_TAIL_CHARS) return shortenPath(path, maxChars);
  // Narrow box: show the last segment only, but keep the leading ellipsis so a
  // lone segment never looks like the whole path.
  const segments = path.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  return last ? `…/${last}` : shortenPath(path, maxChars);
}

/**
 * Renders a path elided from the START (tail kept) to fit the available width.
 * Measures its own box so the visible tail follows the real layout. It is a
 * real button: the full path stays in `aria-label`/`title`, and activating it
 * copies the full path to the clipboard.
 */
export default function PathTail({ path, className }: { path: string; className?: string }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [maxChars, setMaxChars] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => setMaxChars(estimatePathChars(el.clientWidth, measureCharWidth(el)));
    apply();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(apply);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", apply);
    return () => window.removeEventListener("resize", apply);
  }, []);

  // Clear the "Copied" feedback after a moment; the timer is cleaned up on
  // unmount and on a rapid second copy.
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  const copy = async () => {
    if (!path) return;
    try {
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (!clipboard?.writeText) return;
      await clipboard.writeText(path);
      setCopied(true);
    } catch {
      // Clipboard denied or unavailable: the path stays readable, no throw.
    }
  };

  return (
    <button
      ref={ref}
      type="button"
      className={
        (className ?? "") +
        " min-w-0 cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface rounded-sm"
      }
      title={copied ? "Copied" : path}
      aria-label={copied ? `${path} (copied)` : path}
      data-copied={copied ? "true" : undefined}
      onClick={copy}
    >
      {/* The full path is exposed once to assistive tech via aria-label on the
          button; the visible copy is shortened and never copies a second full
          path into a selection. */}
      <span aria-hidden="true" className="select-none">{displayPath(path, maxChars)}</span>
    </button>
  );
}
