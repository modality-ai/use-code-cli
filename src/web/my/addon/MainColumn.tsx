"use client";
import type { ReactNode } from "react";
import { useAddonResizeContext } from "./addon-resize-context";
import { MAIN_MIN } from "../../../lib/web/sidebar-resize";

/**
 * /my/addon's main column: takes the width the rails leave. It keeps the same
 * minimum the rails clamp against, enforced on main itself, and steps out of
 * the flow (hidden) while the right column is maximized over it.
 */
export function MainColumn({ children }: { children?: ReactNode }) {
  const { expanded } = useAddonResizeContext();
  return (
    <main
      data-column="main"
      style={{ minWidth: MAIN_MIN }}
      hidden={expanded}
      className="border-border bg-surface min-h-0 flex-1 overflow-auto rounded-sm border p-3"
    >
      {children}
    </main>
  );
}

export default MainColumn;
