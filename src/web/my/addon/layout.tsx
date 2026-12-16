import type { ReactNode } from "react";
import { dividerClass } from "./AddonControls";
import { AddonResizeContext } from "./addon-resize-context";
import { NAV, useAddonResize } from "./use-addon-resize";

/**
 * /my/addon's layout (Next.js convention, applied automatically by the
 * runner): the shell the columns sit in, plus the nav rail's drag handle. No
 * columns and no content - page.tsx renders MainColumn and RightColumn, and
 * they arrive here as children.
 *
 * It wraps a client route, so it ships to the browser as well: the runner
 * composes it around the page in both the server tree and the route's browser
 * entry (src/runner/server.ts, tools/build-client.ts). Keep it client-safe.
 *
 * The layout owns the resize / maximize state (use-addon-resize.ts) because it
 * owns the shell, and shares it through AddonResizeContext: MainColumn and
 * RightColumn read it wherever the page puts them, so the page passes none.
 *
 * Geometry follows the session page's shell: the nav rail is AppShell's
 * SideNav (outside this shell), main takes the leftover width, and the right
 * column is fixed at the right from lg (1024px) up.
 */
export default function AddonLayout({ children }: { children?: ReactNode }) {
  const resize = useAddonResize();
  return (
    <AddonResizeContext.Provider value={resize}>
      <div
        data-addon-shell
        // Maximized: the right column's group-data-expanded classes key off it.
        data-expanded={resize.expanded || undefined}
        // The right column is fixed at lg (out of the flow); its space is
        // reserved by body padding-right, like the nav's padding-left (see
        // styles/index.css), so the app column centers between the two rails.
        className="flex min-h-[calc(100dvh-6rem)] flex-col gap-3 lg:flex-row lg:gap-4 group/shell"
      >
        {/* The nav rail is fixed and outside this shell, so its divider is fixed too. */}
        <div
          data-resize="nav"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize navigation"
          aria-valuemin={NAV.min}
          aria-valuemax={NAV.max}
          aria-valuenow={NAV.def}
          tabIndex={0}
          title="Drag to resize"
          className={`${dividerClass} fixed top-0 bottom-0 left-(--addon-nav-w) z-20`}
        />
        {children}
      </div>
    </AddonResizeContext.Provider>
  );
}
