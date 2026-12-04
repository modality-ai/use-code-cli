import { Fragment, type ReactNode } from "react";

export interface BreadcrumbItem {
  label: string;
  href?: string;
  title?: string;
}

export interface BreadcrumbProps {
  items: BreadcrumbItem[];
  className?: string;
  currentAs?: "h1" | "span";
  currentClassName?: string;
  children?: ReactNode;
}

const DEFAULT_H1_CLASSES =
  "text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary";
const DEFAULT_SPAN_CLASSES = "truncate text-xs font-medium text-text-muted";
const LINK_CLASSES =
  "text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const MUTED_SPAN_CLASSES = "text-xs text-text-muted";

/**
 * Shared breadcrumb nav. Link items render as anchors when `href` is set (or a
 * muted span otherwise); the last item is the current page and always ignores
 * its `href`, rendering as `currentAs` (default `h1`). `children` render after
 * the current item inside the nav, for trailing slots like timestamps/counts.
 */
export default function Breadcrumb({
  items,
  className,
  currentAs = "h1",
  currentClassName,
  children,
}: BreadcrumbProps) {
  const lastIndex = items.length - 1;
  return (
    <nav aria-label="Breadcrumb" className={className}>
      {items.map((item, index) => {
        const isCurrent = index === lastIndex;
        let node: ReactNode;
        if (isCurrent) {
          node = currentAs === "span" ? (
            <span className={currentClassName ?? DEFAULT_SPAN_CLASSES} title={item.title}>
              {item.label}
            </span>
          ) : (
            <h1 className={currentClassName ?? DEFAULT_H1_CLASSES} title={item.title}>
              {item.label}
            </h1>
          );
        } else if (item.href) {
          node = (
            <a href={item.href} className={LINK_CLASSES} title={item.title}>
              {item.label}
            </a>
          );
        } else {
          node = (
            <span className={MUTED_SPAN_CLASSES} title={item.title}>
              {item.label}
            </span>
          );
        }
        return (
          <Fragment key={index}>
            {index > 0 && (
              <span className="text-text-muted" aria-hidden="true">
                /
              </span>
            )}
            {node}
          </Fragment>
        );
      })}
      {children}
    </nav>
  );
}
