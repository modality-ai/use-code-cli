"use client";
import type { ReactNode } from "react";
import { AsideToggle, Icon, controlClass, dividerClass } from "./AddonControls";
import { useAddonResizeContext } from "./addon-resize-context";
import { ASIDE, TOGGLE_ID } from "./use-addon-resize";

/**
 * /my/addon's right column. Fixed at the right from lg (1024px) up; below it
 * it is an ordinary block under main, full width - a page whose whole point is
 * this column (e.g. /my/see-desktop) must stay usable on a phone.
 *
 * It COLLAPSES TO A RAIL (44px), never to nothing: the hidden checkbox is the
 * only state, and both controls are <label for> it, so collapse works with no
 * client JavaScript. The shell (layout.tsx) reacts to the same checkbox with
 * has-checked. Maximized, the column spans from the nav's edge to the
 * viewport's, main is hidden, and restore is the only control.
 *
 * `title` labels the header; `children` fill the body below it, hidden with
 * the header when collapsed to the rail. The resize / maximize state comes
 * from AddonResizeContext (provided by layout.tsx).
 */
export interface RightColumnProps {
  title?: ReactNode;
  children?: ReactNode;
}

export function RightColumn({ title, children }: RightColumnProps) {
  const { expanded, onToggleExpanded, onToggleChange } = useAddonResizeContext();
  const expandLabel = expanded ? "Restore right panel width" : "Expand right panel to full width";
  return (
    <aside
      data-column="aside"
      aria-label="Right region"
      className="border-border bg-surface min-h-0 w-full shrink-0 overflow-y-auto rounded-sm border p-3 has-checked:lg:w-11 has-checked:lg:p-0 lg:fixed lg:top-0 lg:right-0 lg:bottom-0 lg:z-10 lg:block lg:h-dvh lg:w-(--addon-aside-w) lg:group-data-expanded/shell:left-(--addon-nav-w) lg:group-data-expanded/shell:w-auto"
    >
      {/* First child: the collapse state, and the peer everything below reacts to. */}
      <input
        id={TOGGLE_ID}
        type="checkbox"
        className="peer sr-only"
        aria-label="Toggle right panel"
        tabIndex={-1}
        onChange={onToggleChange}
      />
      <div
        data-resize="aside"
        hidden={expanded}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize right panel"
        aria-valuemin={ASIDE.min}
        aria-valuemax={ASIDE.max}
        aria-valuenow={ASIDE.def}
        tabIndex={0}
        title="Drag to resize"
        className={`${dividerClass} absolute top-0 bottom-0 left-0 peer-checked:hidden`}
      />
      <div data-aside-header="" className="peer-checked:hidden">
        <div className="mb-2 flex items-center justify-between gap-2">
          {/* A block wrapper: a title may be flow content (a breadcrumb <nav>), which a <span> may not hold. */}
          <div data-aside-title="" className="text-text-muted text-xs tracking-wide uppercase">
            {title}
          </div>
          <span className="flex items-center gap-1">
            <button
              type="button"
              data-expand-aside=""
              onClick={onToggleExpanded}
              aria-expanded={expanded}
              aria-label={expandLabel}
              title={expandLabel}
              className={controlClass}
            >
              <Icon name={expanded ? "restore" : "maximize"} />
            </button>
            {!expanded && (
              <AsideToggle label="Collapse right panel">
                <Icon name="collapse" />
              </AsideToggle>
            )}
          </span>
        </div>
      </div>
      {children != null && (
        <div data-aside-body="" className="peer-checked:hidden">
          {children}
        </div>
      )}
      {!expanded && (
        <div data-aside-rail="" className="hidden w-full flex-col items-center gap-2 pt-2 peer-checked:flex">
          <span aria-hidden="true" className="bg-border h-6 w-px" />
          <AsideToggle label="Expand right panel">
            <Icon name="reopen" />
          </AsideToggle>
        </div>
      )}
    </aside>
  );
}

export default RightColumn;
