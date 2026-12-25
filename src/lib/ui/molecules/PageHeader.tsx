import type { ReactNode } from "react";
import Breadcrumb, { type BreadcrumbItem } from "./Breadcrumb";

export interface PageHeaderProps {
  /**
   * The breadcrumb: where the page lives, its last item the page
   * itself (rendered as the h1). Entity names should set `truncate`.
   */
  trail: BreadcrumbItem[];
  /** This page's key as the app shell records it: turns on the way back. */
  returnFor?: string;
  /** Trailing IconLinks. */
  actions?: ReactNode;
}

const H1_CLASSES = "min-w-0 truncate text-2xl font-semibold font-display";

/**
 * The project-run page header: the breadcrumb row with the actions pushed to
 * the right. The actions sit beside the nav, not in it (they are commands,
 * not places). The h1 truncates; its full text is in `title`. Below sm the
 * breadcrumb keeps the whole first row and the actions wrap under it,
 * so the entity name is not squeezed to a few letters by the icons.
 */
export default function PageHeader({ trail, returnFor, actions }: PageHeaderProps) {
  return (
    <div className="mb-4 flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap sm:gap-3">
      <Breadcrumb
        className="min-w-0 basis-full sm:basis-auto sm:flex-1"
        currentClassName={H1_CLASSES}
        returnFor={returnFor}
        items={trail}
      />
      {actions ? <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}
