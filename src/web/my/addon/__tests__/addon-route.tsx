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

/**
 * react-dom/server stamps a context with its renderer while rendering a
 * provider and never clears the stamp. Bun runs every test file in one
 * process, so after another file server-renders /my/addon
 * (runner/__tests__/nested-layout.test.ts), react-dom/client finds the
 * server's stamp on AddonResizeContext and logs "Detected multiple renderers
 * concurrently rendering the same context provider". A browser never runs
 * both renderers, so clear the dev-only stamp before each client render.
 */
const clearServerRendererStamp = () => {
  (AddonResizeContext as { _currentRenderer?: unknown })._currentRenderer = null;
};

export default function AddonRoute() {
  clearServerRendererStamp();
  return <AddonLayout>{decodePayload(ADDON_TREE, ADDON_REGISTRY)}</AddonLayout>;
}
