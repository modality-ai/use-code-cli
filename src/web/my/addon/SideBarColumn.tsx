"use client";
import React, { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { ColumnToggle, Icon, dividerClass } from "../../../lib/web/column-controls";
import { SIDEBAR, useSidebarResize } from "../../../lib/web/sidebar-resize";
import { SIDEBAR_TOGGLE_ID, revealScrollLeft } from "../../../lib/web/sidebar-state";
import { useShellPath } from "../../../lib/web/shell-path";

/**
 * The left column (Phase 21 §2). AppShell renders the default one (NavLinks,
 * no title); a page may render its own, which hides the default in CSS.
 *
 * It COLLAPSES TO A RAIL (44px), never to nothing. The one state is the
 * hidden checkbox #sidebar-toggle, which AppShell renders once: both toggles
 * here are <label for> it, so collapse works with no client JavaScript, and
 * the hiding rules live in styles/index.css (body:has(#sidebar-toggle:checked)).
 *
 * Only the body scrolls: the aside is overflow-hidden, so the header stays put
 * and the absolutely placed handle keeps the column's full height.
 *
 * Phones (D1, Q1 = A; T36, Q4 = b): every left column, the default nav row
 * and a page's own, is always open there, with no collapse control. Both
 * toggles and the rail are display:none below lg, and index.css applies the
 * collapsed state (#sidebar-toggle, the ucc-sidebar cookie) only from lg up,
 * so a column collapsed on desktop shows open on a phone, its state kept. An
 * untitled column is one row of its body (the default: the nav links, its
 * current link scrolled into view, T16); a titled one keeps its title row.
 *
 * It is an <aside> (complementary), not a <nav>: a page column may hold
 * anything. NavLinks brings its own <nav aria-label="Main">.
 */
interface SideBarColumnProps {
  /** Header label. Optional (Q4); the default column has none (Q10). */
  title?: ReactNode;
  /** The aside's accessible name. Defaults to `title` when it's a string, else "Sidebar". */
  label?: string;
  /** "page" (the default value) for a page's own column; only AppShell passes "default". */
  variant?: "page" | "default";
  children?: ReactNode;
}

export function SideBarColumn({ title, label, variant = "page", children }: SideBarColumnProps) {
  const handleRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useSidebarResize(handleRef);
  const refreshFade = useEdgeFade(bodyRef);
  const isDefault = variant === "default";
  useRevealCurrentLink(bodyRef, isDefault, useShellPath(), refreshFade);
  const hasTitle = title != null && title !== false && title !== "";
  // Long titles truncate: the full text on hover. (No aria-label on the
  // generic <div>: screen readers already read the full, untruncated text.)
  const titleText = typeof title === "string" ? title : undefined;
  // No children, no body (as RightColumn): an empty body plus the header's
  // margin left ~26px of blank space on a phone.
  const hasBody = children != null && children !== false;
  const name = label ?? (typeof title === "string" && title ? title : "Sidebar");
  // T36: no title and no body leaves nothing to show on a phone (no toggle there).
  const empty = !hasTitle && !hasBody;
  return (
    <aside
      data-sidebar={variant}
      // T8: index.css reads it for the pinned bar's phone height (46px).
      data-sidebar-bodyless={hasBody ? undefined : ""}
      // T36: ...and this one for an empty column, hidden on phones (0px).
      data-sidebar-empty={empty ? "" : undefined}
      aria-label={name}
      className={
        // No margin here: the default column's phone gap comes from index.css
        // (#root > [data-sidebar=default]); a page column sits in its page's
        // flex shell, whose gap already spaces it.
        "border-border bg-surface relative flex flex-col overflow-hidden rounded-sm border px-2 py-3 " +
        "lg:fixed lg:inset-y-0 lg:left-0 lg:z-10 lg:w-(--sidebar-w)" +
        // Phones, no title: one 48px row of the body (links scroll sideways), 2px sides.
        (hasTitle ? "" : " max-lg:h-12 max-lg:flex-row max-lg:items-center max-lg:px-0.5 max-lg:py-0") +
        // Phones, no body: just the title row, 44px + border.
        (hasBody ? "" : " max-lg:py-0") +
        (empty ? " max-lg:hidden" : "")
      }
    >
      <div
        ref={handleRef}
        data-sidebar-resize=""
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR.min}
        aria-valuemax={SIDEBAR.max}
        aria-valuenow={SIDEBAR.def}
        tabIndex={0}
        title="Drag to resize"
        className={`${dividerClass} absolute inset-y-0 right-0`}
      />
      <div
        data-sidebar-header=""
        className={
          "mr-1 flex min-h-6 items-center gap-2 max-lg:mr-0 " +
          (hasBody ? "mb-2 " : "") +
          // T36, phones: a title row keeps the 44px the button used to give it,
          // the title centred and using the full width; untitled, the header
          // held only the button, so it is gone (no divider, no padding).
          (hasTitle ? "justify-between max-lg:min-h-11" : "justify-end max-lg:hidden")
        }
      >
        {hasTitle && (
          <div data-sidebar-title="" title={titleText} className="text-text-muted min-w-0 truncate text-xs tracking-wide uppercase max-lg:pl-1">
            {title}
          </div>
        )}
        <ColumnToggle
          htmlFor={SIDEBAR_TOGGLE_ID}
          label="Collapse sidebar"
          toggle="collapse"
          focusNext="reopen"
          className="max-lg:hidden"
        >
          <Icon name="collapse-left" />
        </ColumnToggle>
      </div>
      {hasBody && (
        <div
          ref={bodyRef}
          data-sidebar-body=""
          className={
            "min-h-0 flex-1 overflow-y-auto" +
            (hasTitle ? "" : " max-lg:min-w-0 max-lg:overflow-x-auto max-lg:overflow-y-hidden max-lg:[scrollbar-width:none]")
          }
        >
          {children}
        </div>
      )}
      {/* The desktop rail; never on phones (T36). */}
      <div data-sidebar-rail="" className="flex flex-col items-center gap-2 pt-2 max-lg:hidden">
        <span aria-hidden="true" className="bg-border h-6 w-px" />
        <ColumnToggle
          htmlFor={SIDEBAR_TOGGLE_ID}
          label="Expand sidebar"
          toggle="reopen"
          focusNext="collapse"
        >
          <Icon name="reopen-left" />
        </ColumnToggle>
      </div>
    </aside>
  );
}

/**
 * Marks which edge of a horizontally scrolling body is cut (data-fade =
 * start | end | both), for index.css's 24px mask fade. Only the phone row
 * scrolls sideways; anywhere else the attribute stays unset.
 */
function useEdgeFade(ref: React.RefObject<HTMLElement | null>): React.RefObject<(() => void) | null> {
  const refresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    const el = ref.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      const start = max > 1 && el.scrollLeft > 1;
      const end = max > 1 && el.scrollLeft < max - 1;
      const fade = start && end ? "both" : start ? "start" : end ? "end" : null;
      if (fade) el.setAttribute("data-fade", fade);
      else el.removeAttribute("data-fade");
    };
    update();
    refresh.current = update;
    el.addEventListener("scroll", update, { passive: true });
    win.addEventListener("resize", update);
    return () => {
      refresh.current = null;
      el.removeEventListener("scroll", update);
      win.removeEventListener("resize", update);
    };
  }, [ref]);
  return refresh;
}

/**
 * D1/T16: the phone nav row reveals its current link (a[aria-current]) on
 * mount and on every page swap, by setting the row's own scrollLeft
 * (revealScrollLeft): a link already in view leaves the row alone; one under
 * an edge fade or off the row scrolls just into view. Never scrollIntoView or
 * focus(): both scroll the page too (T10). A row that does not scroll
 * sideways (lg+, or everything fits) is left alone. Then the edge fade is
 * refreshed for the new position.
 */
function useRevealCurrentLink(
  ref: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  path: string,
  refreshFade: React.RefObject<(() => void) | null>,
): void {
  useLayoutEffect(() => {
    const row = ref.current;
    if (!enabled || !row || row.scrollWidth <= row.clientWidth) return;
    const link = row.querySelector<HTMLElement>('a[aria-current="page"]');
    if (!link) return;
    const rowBox = row.getBoundingClientRect();
    const box = link.getBoundingClientRect();
    const left = box.left - rowBox.left + row.scrollLeft;
    const next = revealScrollLeft(left, box.width, row.clientWidth, row.scrollWidth, row.scrollLeft);
    if (next !== row.scrollLeft) row.scrollLeft = next;
    refreshFade.current?.();
  }, [enabled, path, ref, refreshFade]);
}

export default SideBarColumn;
