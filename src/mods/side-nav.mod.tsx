import React from "react";
import SideNav from "../lib/web/side-nav";

/**
 * The left navigation rail (fixed rail on wide screens, a scrolling row on
 * narrow ones - that responsiveness lives in SideNav itself).
 * Props: { pathname?: string } - which section is highlighted.
 */
export default function SideNavMod({ props }: { props: Record<string, unknown> }) {
  const pathname = typeof props.pathname === "string" ? props.pathname : "/my/sessions";
  return <SideNav pathname={pathname} />;
}
