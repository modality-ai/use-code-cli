// Subprocess fixture for hydration.test.ts: render one page to a full HTML
// document the way src/runner/server.ts does (layout + boot props).
//
//   bun hydration-ssr.ts <mode> <pageAbsPath> <propsJson> [layoutAbsPaths, comma-separated, outermost first]
//   mode: "server-prod" -> registerServerAutoLazy with a transformed (production) bundle
//         "server-dev"  -> registerServerAutoLazy with an untransformed (dev) bundle
//         "plain"       -> no registration (the server before the #418 fix)
//
// A separate process per render: the module cache keeps one transform per file.
import React from "react";
import { registerServerAutoLazy } from "../../../lib/server/server-auto-lazy";

const [mode, pagePath, propsJson, layoutList] = process.argv.slice(2);
if (mode === "server-prod") registerServerAutoLazy({ enabled: true });
else if (mode === "server-dev") registerServerAutoLazy({ enabled: false });
else if (mode !== "plain") throw new Error(`unknown mode ${mode}`);

const props = JSON.parse(propsJson || "{}");
const { renderDocument } = await import("../../../web/layout");
const Page = (await import(pagePath!)).default;
// Nested layouts wrap the page outermost first, as server.ts does for client routes.
const layouts = await Promise.all(
  (layoutList ? layoutList.split(",") : []).map(async (file) => (await import(file)).default),
);
const children = layouts.reduceRight<React.ReactElement>(
  (child, Layout) => React.createElement(Layout, null, child),
  React.createElement(Page, props),
);
const html = await renderDocument({
  title: "t",
  children,
  bootProps: props,
  cssHref: "/x.css",
});
process.stdout.write(html);
