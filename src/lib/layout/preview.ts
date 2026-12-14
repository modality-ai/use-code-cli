import type { LayoutDocument, LayoutNode, LayoutSize } from "./types";
import { breakpointIndexFor, resolveNode } from "./validate";

/**
 * A text rendering of a layout tree: indentation is nesting, one line per
 * node, hidden nodes marked. It is a capture of the LAYOUT DATA (what the
 * engine would mount where), not a pixel rendering - enough to compare
 * structure between screens and widths in a terminal or a test.
 */

export interface PreviewOptions {
  /** Frame width in characters (lines are truncated to it). */
  cols?: number;
  /** Frame height in lines (the output is padded to it). */
  rows?: number;
  /** Viewport width in px for the responsive rules (default cols * 8). */
  widthPx?: number;
  /** Which child of each stack to show, by stack id (default: the first). */
  stackChild?: Record<string, number>;
}

const PX_PER_COL = 8;

function sizeLabel(size: LayoutSize | undefined): string {
  if (!size) return "";
  if ("px" in size) return ` ${size.px}px`;
  return ` weight ${size.weight}`;
}

/** Render one layout to lines of text. */
export function renderLayoutText(layout: LayoutDocument, options: PreviewOptions = {}): string[] {
  const cols = options.cols ?? 100;
  const rows = options.rows ?? 40;
  const widthPx = options.widthPx ?? cols * PX_PER_COL;
  const bp = breakpointIndexFor(widthPx);
  const lines: string[] = [];
  const push = (line: string) => lines.push(line.length > cols ? line.slice(0, Math.max(0, cols - 1)) + "…" : line);

  const bpName = bp < 0 ? "below sm" : ["sm", "md", "lg", "xl"][bp];
  push(`${layout.name} · ${cols}x${rows} · breakpoint ${bpName} (${widthPx}px)`);
  push("");

  const walk = (node: LayoutNode, depth: number) => {
    const pad = "  ".repeat(depth);
    const { hidden, size } = resolveNode(node, bp);
    if (node.type === "block") {
      const props = Object.entries(node.content.props ?? {})
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
      const text = props ? ` ${props}` : "";
      push(`${pad}${hidden ? "(hidden) " : ""}${node.id} <${node.content.mod}>${sizeLabel(size)}${text}`);
      return;
    }
    if (node.type === "stack") {
      push(`${pad}${hidden ? "(hidden) " : ""}${node.id} stack${sizeLabel(size)}`);
      // A stack shows one child at a time; the rest are listed collapsed.
      const show = Math.min(Math.max(options.stackChild?.[node.id] ?? 0, 0), Math.max(node.children.length - 1, 0));
      node.children.forEach((child, i) => {
        if (i === show) walk(child, depth + 1);
        else push(`${pad}  ${child.id} (not shown)`);
      });
      return;
    }
    push(`${pad}${hidden ? "(hidden) " : ""}${node.id} ${node.type}${sizeLabel(size)}`);
    for (const child of node.children) walk(child, depth + 1);
  };

  walk(layout.root, 0);
  while (lines.length < rows) lines.push("");
  return lines.slice(0, rows);
}
