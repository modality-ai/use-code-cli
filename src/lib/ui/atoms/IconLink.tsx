import type { ReactNode } from "react";

export interface IconLinkProps {
  href: string;
  /** Used for both the title and the aria-label. */
  label: string;
  /** An <svg> from lib/web/icons.tsx. */
  icon: ReactNode;
  className?: string;
}

/**
 * A 44×44 icon-only link with the app's focus ring. Rest: muted, no border;
 * hover: border + surface + primary text; focus-visible: 2px ring, 2px paper
 * offset.
 */
export default function IconLink({ href, label, icon, className }: IconLinkProps) {
  return (
    <a
      href={href}
      title={label}
      aria-label={label}
      className={
        "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border border-transparent text-text-muted transition-colors duration-150 hover:border-border hover:bg-surface hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-paper" +
        (className ? ` ${className}` : "")
      }
    >
      {icon}
    </a>
  );
}
