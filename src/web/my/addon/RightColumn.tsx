"use client";
import type { ReactNode } from "react";
import { Icon, controlClass, dividerClass, phoneTargetClass } from "../../../lib/web/column-controls";
import { AsideToggle } from "./AddonControls";
import { useAddonResizeContext } from "./addon-resize-context";
import { ASIDE, TOGGLE_ID } from "./use-addon-resize";
import { HIDDEN_TOGGLE_STYLE } from "../../../lib/web/sidebar-state";

/**
 * /my/addon's right column. Fixed at the right from lg (1024px) up; below it
 * it is an ordinary block under main, full width - a page whose whole point is
 * this column (e.g. /my/see-desktop) must stay usable on a phone.
 *
 * It COLLAPSES TO A RAIL (44px), never to nothing: the hidden checkbox is the
 * only state, and both controls are <label for> it, so collapse works with no
 * client JavaScript. The shell (layout.tsx) reacts to the same checkbox with
 * has-checked. Maximized, the column spans from the left column's current
 * edge (--sidebar-edge: its width, or the 44px rail when collapsed) to the
 * viewport's, main is hidden, and restore is the only control.
 *
 * `title` labels the header; `children` fill the body below it, hidden with
 * the header when collapsed to the rail. The resize / maximize state comes
 * from AddonResizeContext (provided by layout.tsx).
 */
export interface RightColumnProps {
  title?: ReactNode;
  /**
   * The title's visible text, for its title= tooltip (T19: the collapsed
   * phone strip truncates it). A string title is its own; pass this when the
   * title is an element, such as a breadcrumb (its current page's label).
   */
  titleText?: string;
  children?: ReactNode;
}

export function RightColumn({ title, titleText, children }: RightColumnProps) {
  const tooltip = titleText ?? (typeof title === "string" ? title : undefined);
  const { expanded, onToggleExpanded, onToggleChange } = useAddonResizeContext();
  const expandLabel = expanded ? "Restore right panel width" : "Expand right panel to full width";
  return (
    <aside
      data-column="aside"
      aria-label="Right region"
      // overflow-hidden + flex-col: only the body scrolls (T6), so the
      // absolutely placed handle keeps the column's full height instead of
      // scrolling away with tall content (the SideBarColumn pattern).
      className="border-border bg-surface flex min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-sm border p-3 has-checked:lg:w-11 has-checked:lg:p-0 lg:fixed lg:top-0 lg:right-0 lg:bottom-0 lg:z-10 lg:flex lg:h-dvh lg:w-(--addon-aside-w) lg:group-data-expanded/shell:left-(--sidebar-edge) lg:group-data-expanded/shell:w-auto"
    >
      {/* First child: the collapse state, and the peer everything below reacts to. */}
      <input
        id={TOGGLE_ID}
        type="checkbox"
        className="peer sr-only"
        // T14: fixed, so focusing it (a pre-hydration label click) can't scroll the page.
        style={HIDDEN_TOGGLE_STYLE}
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
      <div data-aside-header="" className="shrink-0 peer-checked:hidden">
        <div className="mb-2 flex items-center justify-between gap-2">
          {/* A block wrapper: a title may be flow content (a breadcrumb <nav>), which a <span> may not hold. */}
          {/* min-w-0 + overflow-hidden: a long title (a breadcrumb) truncates in place, never pushing the aside sideways. */}
          {/* T19: on a phone this same node is the collapsed strip's title (index.css), never a copy: one <nav> for a breadcrumb. */}
          <div data-aside-title="" title={tooltip} className="text-text-muted min-w-0 flex-1 overflow-hidden text-xs tracking-wide uppercase">
            {title}
          </div>
          <span data-aside-controls="" className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-expand-aside=""
              onClick={onToggleExpanded}
              aria-expanded={expanded}
              aria-label={expandLabel}
              title={expandLabel}
              // T24: the 44px phone tap target, like the toggles beside it.
              className={`${controlClass} ${phoneTargetClass}`}
            >
              <Icon name={expanded ? "restore" : "maximize"} />
            </button>
            {!expanded && (
              <AsideToggle label="Collapse right panel" toggle="collapse">
                <Icon name="collapse" />
              </AsideToggle>
            )}
          </span>
        </div>
      </div>
      {children != null && (
        <div data-aside-body="" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto peer-checked:hidden">
          {children}
        </div>
      )}
      {!expanded && (
        // T18: below lg the collapsed rail is one row, the toggle alone at the
        // right. Stacked like the desktop rail (pt-2 + divider + gap-2 over the
        // toggle) it was 32px taller than the open header row, so collapsing
        // made the page grow. lg+ keeps the vertical rail with its divider.
        <div
          data-aside-rail=""
          className="hidden w-full flex-col items-center gap-2 pt-2 peer-checked:flex max-lg:flex-row max-lg:justify-end max-lg:gap-0 max-lg:pt-0"
        >
          <span aria-hidden="true" className="bg-border h-6 w-px max-lg:hidden" />
          <AsideToggle label="Expand right panel" toggle="reopen">
            <Icon name="reopen" />
          </AsideToggle>
        </div>
      )}
    </aside>
  );
}

export default RightColumn;
