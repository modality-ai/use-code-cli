import type { ReactNode } from "react";

export interface PageHeaderProps {
  backHref: string;
  backLabel: string;
  /** Truncated; the full text is exposed in the title attribute. */
  title: string;
  /** Trailing IconLinks. */
  actions?: ReactNode;
}

/**
 * The project-run page header, lifted as is: on mobile the back link and the
 * actions share row 1 and the title gets row 2; from `sm` it is one flex row
 * with the actions pushed to the right.
 */
export default function PageHeader({ backHref, backLabel, title, actions }: PageHeaderProps) {
  return (
    <div className="mb-4 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-2 sm:flex sm:flex-wrap sm:gap-x-3">
      <a
        href={backHref}
        className="order-1 shrink-0 whitespace-nowrap text-xs text-accent-collaboration hover:underline"
      >
        {backLabel}
      </a>
      <h1
        className="order-3 col-span-2 min-w-0 truncate text-2xl font-semibold font-display sm:order-2 sm:col-span-1 sm:flex-1"
        title={title}
      >
        {title}
      </h1>
      {actions ? (
        <div className="order-2 flex shrink-0 items-center gap-2 sm:order-3 sm:ml-auto">{actions}</div>
      ) : null}
    </div>
  );
}
