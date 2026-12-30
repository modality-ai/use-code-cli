import React from "react";
import { ColumnToggle, phoneTargetClass } from "../../../lib/web/column-controls";
import { TOGGLE_ID } from "./use-addon-resize";

/**
 * The right column's collapse / reopen control: a ColumnToggle for addon's
 * checkbox. T17: like the left column's, the one used hands focus to its
 * counterpart (collapse <-> reopen) inside the same <aside>, so keyboard users
 * keep their place; its hook is data-aside-toggle, never the sidebar's.
 */
export function AsideToggle({
  label,
  toggle,
  children,
}: {
  label: string;
  toggle: "collapse" | "reopen";
  children: React.ReactNode;
}) {
  return (
    <ColumnToggle
      htmlFor={TOGGLE_ID}
      label={label}
      group="aside"
      toggle={toggle}
      focusNext={toggle === "collapse" ? "reopen" : "collapse"}
      // T24: the left column's 44px phone tap target.
      className={phoneTargetClass}
    >
      {children}
    </ColumnToggle>
  );
}
