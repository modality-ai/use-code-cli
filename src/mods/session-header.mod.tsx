import React from "react";
import { ProjectLine } from "../web/my/session/[name]/SwitcherNav.client";

/**
 * The session header line: hero · branch · path.
 *
 * Mods receive their data from the layout block's content.props, so a layout
 * decides what a region shows without the mod reading global state.
 */
export default function SessionHeader({ props }: { props: Record<string, unknown> }) {
  const str = (k: string) => (typeof props[k] === "string" ? (props[k] as string) : undefined);
  return <ProjectLine hero={str("hero")} branch={str("branch")} cwd={str("cwd")} />;
}
