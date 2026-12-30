"use client";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";
import { DESKTOP_CRUMBS, DESKTOP_LABEL } from "./desktop-crumbs";

/**
 * The right column header's title on /my/see-desktop. RightColumn shows its
 * title in an uppercase, letter-spaced block; the trail resets both so it reads
 * like every other page's.
 */
export function DesktopCrumb() {
  const here = useHerePath("/my/see-desktop");
  useReturnPoint(here, DESKTOP_LABEL);
  return (
    // compact: the 288px aside title has no room for the labelled Back chip
    // or a wrapping trail (it wrapped and overflowed sideways before).
    <Breadcrumb className="normal-case tracking-normal" items={DESKTOP_CRUMBS} currentAs="span" returnFor={here} compact />
  );
}
