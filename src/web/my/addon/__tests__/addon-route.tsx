import AddonLayout from "../layout";
import AddonPage, { type AddonData } from "../page";

/**
 * /my/addon as the runner renders it: layout.tsx wraps page.tsx automatically
 * (src/runner/server.ts and the route's browser entry compose it the same
 * way), with the props loadData returns. Unit tests render this instead of the
 * bare page.
 */
export const ADDON_DATA: AddonData = { mainTitle: "Main", asideTitle: "Right" };

export default function AddonRoute(props: AddonData) {
  return (
    <AddonLayout>
      <AddonPage {...ADDON_DATA} {...props} />
    </AddonLayout>
  );
}
