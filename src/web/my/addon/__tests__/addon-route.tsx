import { decodePayload, renderToPayload, type ClientRegistry } from "../../../../lib/web/server-tree";
import AddonLayout from "../layout";
import { MainColumn } from "../MainColumn";
import AddonPage from "../page";
import { RightColumn } from "../RightColumn";

/**
 * /my/addon as the runner renders it: page.tsx is a server component, so it
 * runs once here (as on the server) and its payload is decoded with the
 * route's client components (as in the browser), inside layout.tsx. Unit
 * tests render this instead of the page, which cannot render client-side.
 */
export const ADDON_REGISTRY: ClientRegistry = {
  "src/web/my/addon/MainColumn.tsx#MainColumn": MainColumn,
  "src/web/my/addon/RightColumn.tsx#RightColumn": RightColumn,
};

export const ADDON_TREE = await renderToPayload(<AddonPage params={{}} searchParams={{}} />, ADDON_REGISTRY);

export default function AddonRoute() {
  return <AddonLayout>{decodePayload(ADDON_TREE, ADDON_REGISTRY)}</AddonLayout>;
}
