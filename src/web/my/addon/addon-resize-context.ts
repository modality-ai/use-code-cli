import { createContext, useContext } from "react";
import type { AddonResizeState } from "./use-addon-resize";

/**
 * The resize / maximize state, provided by layout.tsx (which owns the shell)
 * and read by MainColumn / RightColumn wherever the page puts them.
 *
 * The default is the resting state with no-op handlers, so a column rendered
 * outside the layout (a unit test, a preview) still renders, just inert.
 */
const noop = () => {};
export const AddonResizeContext = createContext<AddonResizeState>({
  expanded: false,
  onToggleExpanded: noop,
  onToggleChange: noop,
});

export const useAddonResizeContext = () => useContext(AddonResizeContext);
