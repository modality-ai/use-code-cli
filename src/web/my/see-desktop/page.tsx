import { MainColumn } from "../addon/MainColumn";
import { RightColumn } from "../addon/RightColumn";
import type { SearchParams } from "../../../lib/web/server-tree";

/**
 * /my/see-desktop route: a server component, scaffolded as a template from
 * /my/addon. The columns are addon's, reused with custom content; how the
 * desktop capture itself is implemented is decided later (see
 * see-desktop-integration-plan.md, Phase E).
 *
 * layout.tsx wraps it automatically (re-exported from /my/addon's) and owns
 * the drag / maximize state; MainColumn and RightColumn read that state from
 * context, so the page passes none. Props given to them must be serializable.
 */
interface SeeDesktopPageProps {
  params: Record<string, string>;
  searchParams: SearchParams;
}

export default async function SeeDesktopPage(_props: SeeDesktopPageProps) {
  return (
    <>
      <MainColumn>{/* desktop preview content goes here */}</MainColumn>
      <RightColumn title="Right">{/* side panel content goes here */}</RightColumn>
    </>
  );
}
