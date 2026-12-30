"use client";
import { useHerePath, useReturnPoint } from "../../lib/web/return-point";

/**
 * Registers a server page's human label for the way back (Phase 20): the
 * label other pages' Back chip and crumbs show for it. Without one, the chip
 * falls back to document.title, which for a server-tree page is its route
 * dir ("← Back to my/addon").
 *
 * A server page cannot call the hook itself, so it renders this client
 * boundary, which renders nothing.
 */
export function ReturnLabel({ path, label }: { path: string; label: string }) {
  const here = useHerePath(path);
  useReturnPoint(here, label);
  return null;
}

export default ReturnLabel;
