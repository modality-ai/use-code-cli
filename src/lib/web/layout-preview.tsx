import React from "react";
import { LayoutNodeView } from "./layout-view";
import { defaultLayout } from "../layout/default-layout";
import { breakpointIndexFor } from "../layout/validate";
import type { LayoutDocument } from "../layout/types";

/**
 * The mod-ui preview: ?layout=default on a real page renders the default
 * layout instead of the hardcoded tree, for a side-by-side visual diff.
 *
 * The old page tree stays the source of truth until the diff passes (Q5);
 * this component exists so the comparison is possible, not to replace it.
 */
export const LAYOUT_PREVIEW_PARAM = "layout";

/** True when the request asked for the layout preview. */
export function wantsLayoutPreview(search?: string): boolean {
  if (!search) return false;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return params.get(LAYOUT_PREVIEW_PARAM) === "default";
}

/**
 * Width-aware wrapper: breakpointIndexFor needs a real width, which only the
 * browser knows. Server rendering assumes the widest (index 3) so the preview
 * is deterministic; the browser re-renders on resize.
 */
export function LayoutPreview({ layout = defaultLayout }: { layout?: LayoutDocument }) {
  const [breakpoint, setBreakpoint] = React.useState(3);
  React.useEffect(() => {
    const update = () => setBreakpoint(breakpointIndexFor(window.innerWidth));
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return (
    <div data-layout-preview={layout.name} className="flex min-h-full flex-col">
      {/* The preview runs inside the existing shell: its fixed rail is already
          drawn around this tree, so the preview tree starts at the content. */}
      <LayoutNodeView node={layout.root} breakpoint={breakpoint} />
    </div>
  );
}
