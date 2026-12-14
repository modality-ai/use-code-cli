import React from "react";
import { ModHost, type ModError } from "./mods";
import { breakpointIndexFor, resolveNode } from "../layout/validate";
import type { LayoutDocument, LayoutNode, LayoutSize } from "../layout/types";

/**
 * Renders a layout tree to flex boxes.
 *
 * Sizes are inline styles rather than classes: a layout is data, so its sizes
 * are arbitrary numbers, and the project's Tailwind theme only emits classes
 * that appear literally in source (a JSON on disk is not scanned).
 */

/**
 * The viewport breakpoint index, updated on resize (cheap: a matchMedia-free resize listener).
 *
 * Starts at -1 everywhere, including the browser: the server cannot know the
 * viewport, so its markup is always the -1 tree. The first client render must
 * match that markup or hydration fails; the effect then measures the real
 * width and re-renders once.
 */
export function useBreakpointIndex(): number {
  const [index, setIndex] = React.useState(-1);
  React.useEffect(() => {
    const onResize = () => setIndex(breakpointIndexFor(window.innerWidth));
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return index;
}

/** Main-axis sizing for one child: fixed px, or a share of the leftover space. */
function sizeStyle(size: LayoutSize | undefined, axis: "row" | "column"): React.CSSProperties {
  if (!size) return {};
  if ("px" in size) {
    return axis === "row" ? { flex: `0 0 ${size.px}px`, width: size.px } : { flex: `0 0 ${size.px}px`, height: size.px };
  }
  return { flex: `${size.weight} 1 0%`, minWidth: 0, minHeight: 0 };
}

interface NodeProps {
  node: LayoutNode;
  breakpoint: number;
  onModError?: (error: ModError | null) => void;
  /** Divider requested by the previous sibling. */
  dividerBefore?: boolean;
}

/** One node: hidden nodes render nothing, containers recurse, blocks host a mod. */
export function LayoutNodeView({ node, breakpoint, onModError, dividerBefore }: NodeProps): React.ReactNode {
  const { hidden, size } = resolveNode(node, breakpoint);
  if (hidden) return null;

  const divider = dividerBefore ? (
    <div
      aria-hidden="true"
      className="bg-border shrink-0"
      style={node.type === "row" ? undefined : { height: 1 }}
      data-layout-divider=""
    />
  ) : null;

  if (node.type === "block") {
    return (
      <>
        {divider}
        <div data-layout-block={node.id} className="min-h-0 min-w-0" style={{ display: "flex", flexDirection: "column", ...sizeStyle(size, "column") }}>
          <ModHost
            mod={node.content.mod}
            blockId={node.id}
            props={node.content.props ?? {}}
            onError={onModError}
          />
        </div>
      </>
    );
  }

  const axis = node.type === "stack" ? "column" : node.type;
  const style: React.CSSProperties =
    node.type === "stack"
      ? // A stack shows one child at a time: grid rows stack them in one cell.
        { display: "grid", gridTemplateRows: "1fr", ...sizeStyle(size, "column") }
      : {
          display: "flex",
          flexDirection: axis,
          ...(axis === "row" ? { flexWrap: "nowrap" as const } : {}),
          ...sizeStyle(size, axis),
        };

  return (
    <>
      {divider}
      <div
        data-layout-container={node.id}
        data-layout-kind={node.type}
        style={{ minWidth: 0, minHeight: 0, ...style }}
      >
        {node.children.map((child, i) => (
          <LayoutNodeView
            key={child.id}
            node={child}
            breakpoint={breakpoint}
            onModError={onModError}
            dividerBefore={i > 0 && (child.divider ?? false)}
          />
        ))}
      </div>
    </>
  );
}

interface LayoutViewProps {
  layout: LayoutDocument;
  onModError?: (error: ModError | null) => void;
  className?: string;
}

/** A whole layout: root node at the current breakpoint. */
export default function LayoutView({ layout, onModError, className }: LayoutViewProps) {
  const breakpoint = useBreakpointIndex();
  return (
    <div className={className} data-layout={layout.name} style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
      <LayoutNodeView node={layout.root} breakpoint={breakpoint} onModError={onModError} />
    </div>
  );
}
