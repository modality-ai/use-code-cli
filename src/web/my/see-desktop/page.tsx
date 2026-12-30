import { MainColumn } from "../addon/MainColumn";
import { RightColumn } from "../addon/RightColumn";
import { desktopCaptureSupported } from "../../../lib/desktop-capture";
import { DesktopPanel } from "./DesktopPanel.client";
import { DesktopCrumb } from "./DesktopCrumb.client";
import { DESKTOP_LABEL } from "./desktop-crumbs";
import type { SearchParams } from "../../../lib/web/server-tree";

/**
 * /my/see-desktop route: a server component, scaffolded as a template from
 * /my/addon. The columns are addon's, reused with custom content: the right
 * column is the Desktop preview panel (see-desktop-integration-plan.md §4,
 * Phase E). The platform is decided here, on the server, so a non-macOS host
 * renders the 501 copy without the browser ever opening a stream.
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
      <RightColumn title={<DesktopCrumb />} titleText={DESKTOP_LABEL}>
        <DesktopPanel supported={desktopCaptureSupported()} />
      </RightColumn>
    </>
  );
}
