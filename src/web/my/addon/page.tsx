import { SideBarColumn } from "./SideBarColumn";
import { ReturnLabel } from "../ReturnLabel";
import { MainColumn } from "./MainColumn";
import { RightColumn } from "./RightColumn";
import type { SearchParams } from "../../../lib/web/server-tree";

/**
 * /my/addon route: a server component (Next.js App Router style). It runs on
 * the server only and never ships to the browser: it can be async and read
 * server data directly. What it renders travels to the browser as a payload
 * (src/lib/web/server-tree.ts), where the route's generated root rebuilds the
 * same tree with the "use client" components it references - here
 * SideBarColumn, MainColumn and RightColumn. No registration: the build sees a page that reaches "use
 * client" modules without being a client entry (isServerTreePage in
 * tools/build-client.ts) and lists it in server-tree.json.
 *
 * layout.tsx wraps it automatically and owns the drag / maximize state;
 * MainColumn and RightColumn read that state from context, so the page passes
 * none. Props given to them must be serializable (no functions). Its own
 * SideBarColumn replaces AppShell's default one (index.css hides that when a
 * page column exists); on a phone the order is Left, Main, Right.
 */
interface AddonPageProps {
  params: Record<string, string>;
  searchParams: SearchParams;
}

/** The column titles: server data, computed here on every request. */
async function addonTitles(): Promise<{ sideTitle: string; mainTitle: string; asideTitle: string }> {
  return { sideTitle: "Left", mainTitle: "Main", asideTitle: "Right" };
}

export default async function AddonPage(_props: AddonPageProps) {
  const { sideTitle, mainTitle, asideTitle } = await addonTitles();
  return (
    <>
      {/* The label other pages' Back chip shows for /my/addon (not its route dir). */}
      <ReturnLabel path="/my/addon" label="Addon" />
      <SideBarColumn title={sideTitle} />
      <MainColumn>
        <span className="text-text-muted block min-h-[600rem] text-xs tracking-wide uppercase">{mainTitle}</span>
      </MainColumn>
      <RightColumn title={asideTitle} />
    </>
  );
}
