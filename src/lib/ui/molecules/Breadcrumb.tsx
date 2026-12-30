import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { markReturn, originOf, type ReturnRecord } from "../../web/return-point";
import { middleTruncate } from "../../web/middle-truncate";

export interface BreadcrumbItem {
  label: string;
  href?: string;
  title?: string;
  /** Entity name (session, schedule, project): middle-truncated, 22 desktop / 15 mobile. */
  truncate?: boolean;
  /**
   * The current item's own short form below sm (the session page h1 keeps
   * `middleTruncate(title, H1_MOBILE_MAX)`): shown aria-hidden on a phone,
   * while screen readers, and every width from sm up, get the full label.
   */
  mobileLabel?: string;
}

export interface BreadcrumbProps {
  items: BreadcrumbItem[];
  className?: string;
  currentAs?: "h1" | "span";
  currentClassName?: string;
  /** Trailing slot after the trail (timestamps, counts). */
  children?: ReactNode;
  /**
   * This page's path (path + search, as the app shell keys it). Turns on the
   * way back: the ↩ marker or the Back chip (read after mount, so the server
   * render stays the plain trail) and the one-row mobile view. Omit for
   * the static trail.
   */
  returnFor?: string;
  /**
   * For a narrow slot such as a 288px column title: the trail stays on one
   * row and truncates instead of wrapping, and the Back chip is icon-only
   * ("←", with the full "Back to …" as its aria-label and title). Page
   * headers leave it off and keep the labelled chip.
   */
  compact?: boolean;
}

const TRUNCATE_DESKTOP = 22;
const TRUNCATE_MOBILE = 15;

const DEFAULT_H1_CLASSES =
  "text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary";
const DEFAULT_SPAN_CLASSES = "truncate text-xs font-medium text-text-muted";
const LINK_CLASSES =
  "text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
/** Way-back mode links: the 44px row is the hit area, the link itself is 32px. */
const LIVE_LINK_CLASSES = " inline-flex min-h-8 min-w-0 items-center gap-1 whitespace-nowrap rounded-sm";
/** The mobile back slot (`‹ label`), below sm only. */
const MOBILE_BACK_CLASSES = " max-sm:min-h-11 max-sm:gap-0.5 max-sm:text-[13px] max-sm:font-semibold";
const MUTED_SPAN_CLASSES = "text-xs text-text-muted";
const MARKER_CLASSES =
  "hidden size-4 shrink-0 items-center justify-center rounded-sm bg-teal-soft text-[11px] text-accent-collaboration sm:inline-flex";
const CHEVRON = (
  <span aria-hidden="true" className="-mt-0.5 text-lg leading-none sm:hidden">
    ‹
  </span>
);
const CHIP_CLASSES =
  "ml-auto hidden h-8 min-w-0 shrink-0 items-center gap-1.5 rounded-pill border border-teal-line bg-teal-soft px-2.5 text-xs font-semibold whitespace-nowrap text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:inline-flex";

/** Path without search or hash: a crumb and an origin are the same place by path. */
const placeOf = (href: string): string => String(href ?? "").split(/[?#]/)[0] || "";

/**
 * A plain left click on a way-back link marks the target's next mount as a
 * return (crumbs and the Back chip restore), then lets the app shell's
 * link interception navigate as usual. Modified clicks open elsewhere and
 * leave the record alone.
 */
function markOnPlainClick(target: string) {
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (target.startsWith("/my/")) markReturn(target);
  };
}

/**
 * A label, middle-truncated when the item asks for it: 22 characters from sm
 * up, 15 below. Screen readers hear the full name once.
 */
function Label({ item }: { item: BreadcrumbItem }) {
  const label = item.label;
  if (item.mobileLabel !== undefined && item.mobileLabel !== label) {
    return (
      <>
        <span aria-hidden="true" className="sm:hidden" data-h1-short="">
          {item.mobileLabel}
        </span>
        <span className="sr-only sm:not-sr-only">{label}</span>
      </>
    );
  }
  if (!item.truncate || label.length <= TRUNCATE_MOBILE) return <>{label}</>;
  return (
    <>
      <span aria-hidden="true" className="hidden sm:inline">
        {middleTruncate(label, TRUNCATE_DESKTOP)}
      </span>
      <span aria-hidden="true" className="sm:hidden">
        {middleTruncate(label, TRUNCATE_MOBILE)}
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}

const titleOf = (item: BreadcrumbItem): string | undefined =>
  item.title ?? (item.truncate && item.label.length > TRUNCATE_MOBILE ? item.label : undefined);

/**
 * Shared breadcrumb nav: `nav > ol > li`, the last item is the current page
 * (`aria-current="page"`, rendered as `currentAs`, default `h1`, ignoring its
 * `href`); `/` separators are hidden from screen readers. `children` render
 * after the trail, inside the nav.
 *
 * With `returnFor` the trail also shows the way back: the crumb
 * you came from gets a ↩ marker; an origin outside the trail gets a
 * "← Back to ⟨label⟩" chip; no origin (direct visit, reload, expired) leaves
 * the plain trail. Below sm it is one row, `‹ ⟨back target⟩ / ⟨current⟩`,
 * where the back target is the origin, else the parent. The current item
 * is rendered once, so screen readers hear one `h1`.
 */
export default function Breadcrumb({
  items,
  className,
  currentAs = "h1",
  currentClassName,
  children,
  returnFor,
  compact = false,
}: BreadcrumbProps) {
  const live = !!returnFor;
  // Read after mount: the server (and the hydrating first render) has no
  // sessionStorage, so the plain trail is what both render.
  const [origin, setOrigin] = useState<ReturnRecord | null>(null);
  useEffect(() => {
    setOrigin(returnFor ? originOf(returnFor) : null);
  }, [returnFor]);

  const lastIndex = items.length - 1;
  const originIndex = origin
    ? items.findIndex((it, i) => i < lastIndex && !!it.href && placeOf(it.href) === placeOf(origin.from))
    : -1;
  const outside = origin && originIndex < 0 ? origin : null;
  // The parent for the mobile back slot: the nearest linked crumb that is an
  // app page (Home is the side nav's job; list pages show only their h1 on
  // a phone).
  let parentIndex = -1;
  for (let i = lastIndex - 1; i >= 0; i--) {
    const href = items[i]!.href;
    if (href && href !== "/") {
      parentIndex = i;
      break;
    }
  }
  const mobileBackIndex = !live || outside ? -1 : originIndex >= 0 ? originIndex : parentIndex;
  const hasMobileBack = mobileBackIndex >= 0 || !!outside;

  const navClassName = live
    ? "flex min-h-11 min-w-0 items-center gap-2" + (className ? ` ${className}` : "")
    : className;
  const olClassName = compact
    ? "flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden"
    : live
      ? "flex min-w-0 items-center gap-2 max-sm:flex-nowrap sm:flex-wrap"
      : "flex flex-wrap items-center gap-2";

  return (
    <nav aria-label="Breadcrumb" className={navClassName}>
      <ol className={olClassName}>
        {outside && (
          <li className="flex shrink-0 items-center sm:hidden" data-crumb-back="">
            <a
              href={outside.from}
              className={LINK_CLASSES + LIVE_LINK_CLASSES + MOBILE_BACK_CLASSES}
              title={`Back to ${outside.label}`}
              aria-label={`Back to ${outside.label}`}
              onClick={markOnPlainClick(outside.from)}
            >
              {CHEVRON}
              <span className="truncate">{outside.label}</span>
            </a>
          </li>
        )}
        {items.map((item, index) => {
          const isCurrent = index === lastIndex;
          const isOrigin = index === originIndex;
          const isMobileBack = index === mobileBackIndex;
          // Which li a phone shows (live mode): the back slot and the current page.
          // The back slot keeps its full label on a phone (the current page
          // is the one that truncates); shrinking it would slide the "/" over it.
          const liVisibility = !live || isCurrent ? "flex" : isMobileBack ? "flex max-sm:shrink-0" : "hidden sm:flex";
          // The separator before this li; on a phone only the one before the
          // current page shows, and only when there is a back slot.
          const sepVisibility =
            !live || (!isCurrent && !isMobileBack) || (isCurrent && hasMobileBack) ? "" : " hidden sm:inline";
          let node: ReactNode;
          if (isCurrent) {
            node =
              currentAs === "span" ? (
                <span className={currentClassName ?? DEFAULT_SPAN_CLASSES} title={titleOf(item)} aria-current="page">
                  <Label item={item} />
                </span>
              ) : (
                <h1 className={currentClassName ?? DEFAULT_H1_CLASSES} title={titleOf(item)} aria-current="page">
                  <Label item={item} />
                </h1>
              );
          } else if (item.href) {
            const href = isOrigin ? origin!.from : item.href;
            const title = titleOf(item);
            node = (
              <a
                href={href}
                className={
                  LINK_CLASSES +
                  (live ? LIVE_LINK_CLASSES : "") +
                  (isMobileBack ? MOBILE_BACK_CLASSES : "") +
                  (isOrigin ? " font-semibold" : "")
                }
                title={isOrigin ? `${title ? `${title} · ` : ""}Back to where you were` : title}
                data-crumb-origin={isOrigin ? "" : undefined}
                onClick={live ? markOnPlainClick(href) : undefined}
              >
                {isMobileBack && CHEVRON}
                {isOrigin && (
                  <span aria-hidden="true" className={MARKER_CLASSES} data-crumb-marker="">
                    ↩
                  </span>
                )}
                <Label item={item} />
                {isOrigin && <span className="sr-only"> (where you came from)</span>}
              </a>
            );
          } else {
            node = (
              <span className={MUTED_SPAN_CLASSES} title={titleOf(item)}>
                <Label item={item} />
              </span>
            );
          }
          return (
            <li key={index} className={`${liVisibility} min-w-0 items-center gap-2`}>
              {index > 0 && (
                <span className={"text-text-muted" + sepVisibility} aria-hidden="true">
                  /
                </span>
              )}
              {node}
            </li>
          );
        })}
      </ol>
      {children}
      {outside && (
        <a
          href={outside.from}
          className={CHIP_CLASSES}
          title={`Back to ${outside.label}`}
          aria-label={compact ? `Back to ${outside.label}` : undefined}
          data-crumb-chip=""
          data-crumb-chip-compact={compact ? "" : undefined}
          onClick={markOnPlainClick(outside.from)}
        >
          <span aria-hidden="true">←</span>
          {compact ? null : <span className="truncate">Back to {outside.label}</span>}
        </a>
      )}
    </nav>
  );
}
