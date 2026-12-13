import React from "react";

/**
 * The app's left navigation rail.
 *
 * Wide screens get a fixed rail pinned to the viewport's left edge: it starts
 * at the top, is as tall as the viewport, and scrolls on its own (`overflow:
 * auto`) so a long list never pushes the page or gets clipped. Narrow screens
 * cannot afford a permanent rail, so it collapses to one horizontally
 * scrolling row of links above the page.
 *
 * Navigation goes through plain anchors: AppShell intercepts in-app links, so
 * a click swaps the page in place and the rail never has to know about it.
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

export default function SideNav({ pathname }: { pathname: string }) {
  const active = sectionHref(pathname);
  return (
    <nav
      aria-label="Main"
      // Wide: fixed rail on the left edge, full height, own scroll.
      // Narrow: a single scrolling row above the page.
      className="border-border bg-surface fixed top-0 left-0 z-10 flex h-full w-28 flex-col gap-1 overflow-auto border-r py-4 max-lg:h-12 max-lg:w-full max-lg:flex-row max-lg:items-center max-lg:overflow-x-auto max-lg:overflow-y-hidden max-lg:border-r-0 max-lg:border-b max-lg:py-2"
      id="side-nav"
    >
      <ul className="flex flex-col gap-1 max-lg:flex-row">
        {NAV_ITEMS.map((item) => {
          const isActive = item.href === active;
          return (
            <li key={item.href}>
              <a
                href={item.href}
                aria-current={isActive ? "page" : undefined}
                className={
                  "block rounded-sm px-2 py-1 text-xs whitespace-nowrap hover:underline " +
                  (isActive
                    ? "text-accent-collaboration font-semibold"
                    : "text-text-muted")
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
