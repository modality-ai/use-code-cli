import { clearRendererStamp } from "reshow-unit";
import { decodePayload, renderToPayload, type ClientRegistry } from "../../../../lib/web/server-tree";
import { AddonResizeContext } from "../addon-resize-context";
import AddonLayout from "../layout";
import { ReturnLabel } from "../../ReturnLabel";
import { MainColumn } from "../MainColumn";
import AddonPage from "../page";
import { RightColumn } from "../RightColumn";
import { SideBarColumn } from "../SideBarColumn";

/**
 * /my/addon as the runner renders it: page.tsx is a server component, so it
 * runs once here (as on the server) and its payload is decoded with the
 * route's client components (as in the browser), inside layout.tsx. Unit
 * tests render this instead of the page, which cannot render client-side.
 */
export const ADDON_REGISTRY: ClientRegistry = {
  "src/web/my/addon/MainColumn.tsx#MainColumn": MainColumn,
  "src/web/my/addon/RightColumn.tsx#RightColumn": RightColumn,
  "src/web/my/addon/SideBarColumn.tsx#SideBarColumn": SideBarColumn,
  "src/web/my/ReturnLabel.tsx#ReturnLabel": ReturnLabel,
};

export const ADDON_TREE = await renderToPayload(<AddonPage params={{}} searchParams={{}} />, ADDON_REGISTRY);

// AddonResizeContext gets a server render in another file
// (runner/__tests__/nested-layout.test.ts), so clear its mark before each client render.
export default function AddonRoute() {
  clearRendererStamp(AddonResizeContext);
  return <AddonLayout>{decodePayload(ADDON_TREE, ADDON_REGISTRY)}</AddonLayout>;
}
