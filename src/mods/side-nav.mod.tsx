import React from "react";
import { ShellNavContext } from "../lib/web/app-shell";
import SideNav from "../lib/web/side-nav";

/**
 * The left navigation rail (fixed rail on wide screens, a scrolling row on
 * narrow ones - that responsiveness lives in SideNav itself).
 * Props: { pathname?: string } - which section is highlighted.
 */
export default function SideNavMod({ props }: { props: Record<string, unknown> }) {
  const pathname = typeof props.pathname === "string" ? props.pathname : "/my/sessions";
  // The shell already draws the rail today; this block is for when the layout
  // engine owns the shell, and drawing both is a duplicate navigation.
  const drawnByShell = React.useContext(ShellNavContext);
  if (drawnByShell) return null;
  return <SideNav pathname={pathname} />;
}
