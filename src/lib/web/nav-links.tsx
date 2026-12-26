"use client";
import React from "react";
import { useShellPath } from "./shell-path";

/**
 * The app's main navigation links (Phase 21 §5). Only the links: the column
 * around them (fixed rail, width, border, phone row) belongs to whoever
 * renders them, so a page can drop <NavLinks /> into its own column too.
 *
 * Navigation goes through plain anchors: AppShell intercepts in-app links, so
 * a click swaps the page in place and the links never have to know about it.
 */

interface NavItem {
  href: string;
  label: string;
}

/** Primary destinations, matching the pages under src/web/my. */
export const NAV_ITEMS: NavItem[] = [
  { href: "/my/sessions", label: "Sessions" },
  { href: "/my/projects", label: "Projects" },
  { href: "/my/schedule", label: "Schedule" },
  { href: "/my/notifications", label: "Notifications" },
  { href: "/my/uploads", label: "Uploads" },
  { href: "/my/tunnel", label: "Tunnel" },
  { href: "/my/trash", label: "Trash" },
];

/** Path prefix of the section a location belongs to ("/my/session/abc" -> "/my/sessions"). */
export function sectionHref(pathname: string): string | null {
  if (pathname.startsWith("/my/sessions") || pathname.startsWith("/my/session/")) return "/my/sessions";
  if (pathname.startsWith("/my/projects") || pathname.startsWith("/my/project/")) return "/my/projects";
  const item = NAV_ITEMS.find((i) => pathname === i.href || pathname.startsWith(i.href + "/"));
  return item ? item.href : null;
}

/**
 * Phones (D1): the row is always shown, so every link is a 44px target with
 * 12px sides and 13px text, and the current section is a filled teal-soft
 * pill. Desktop keeps its compact links.
 */
const PHONE_LINK = "max-lg:flex max-lg:h-11 max-lg:items-center max-lg:px-3 max-lg:text-[13px] max-lg:hover:no-underline";

/**
 * The links, with the current section marked. The pathname comes from
 * AppShell's ShellPathContext (the page being shown); the prop overrides it.
 */
export function NavLinks({ pathname }: { pathname?: string }) {
  const shellPath = useShellPath();
  const active = sectionHref(pathname ?? shellPath);
  return (
    <nav aria-label="Main">
      <ul className="flex flex-col gap-1 max-lg:flex-row max-lg:gap-0.5">
        {NAV_ITEMS.map((item) => {
          const isActive = item.href === active;
          return (
            <li key={item.href}>
              <a
                href={item.href}
                aria-current={isActive ? "page" : undefined}
                className={
                  "block rounded-sm px-2 py-1 text-xs whitespace-nowrap hover:underline " +
                  PHONE_LINK +
                  (isActive ? " text-accent-collaboration font-semibold max-lg:bg-teal-soft" : " text-text-muted")
                }
              >
                {item.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
