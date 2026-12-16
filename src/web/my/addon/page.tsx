"use client";
import { MainColumn } from "./MainColumn";
import { RightColumn } from "./RightColumn";

/**
 * /my/addon route: the columns and their content, nothing else. layout.tsx
 * wraps it automatically and owns the drag / maximize state; MainColumn and
 * RightColumn read that state from context, so the page passes none.
 *
 * Server data arrives as props: loadData below runs on the server only, and
 * its result reaches the browser as boot props, so both trees render alike.
 * The page ships to the browser, but loadData and every import only it uses
 * are stripped from the bundle first (tools/strip-server-exports.ts, like
 * Next.js's getServerSideProps), so server-only code may live in loadData.
 *
 * The page is its own client root (clientEntry below): the server renders this
 * component and the browser hydrates the very same one, so content written
 * here reaches both trees. Everything in this file except loadData ships to
 * the browser: keep server-only code inside loadData. The nav rail is rendered
 * by AppShell around it.
 */
export const clientEntry = "./page";

/** What loadData returns. JSON only: it is serialized to the browser. */
export interface AddonData {
  mainTitle?: string;
  asideTitle?: string;
}

export async function loadData(): Promise<AddonData> {
  return { mainTitle: "Main", asideTitle: "Right" };
}

export default function AddonPage({ mainTitle, asideTitle }: AddonData) {
  return (
    <>
      <MainColumn>
        <span className="text-text-muted block min-h-[600rem] text-xs tracking-wide uppercase">{mainTitle}</span>
      </MainColumn>
      <RightColumn title={asideTitle} />
    </>
  );
}
