// Subprocess fixture for hydration.test.ts: render one page to a full HTML
// document the way src/runner/server.ts does (layout + boot props).
//
//   bun hydration-ssr.ts <mode> <pageAbsPath> <propsJson>
//   mode: "server-prod" -> registerServerAutoLazy with a transformed (production) bundle
//         "server-dev"  -> registerServerAutoLazy with an untransformed (dev) bundle
//         "plain"       -> no registration (the server before the #418 fix)
//
// A separate process per render: the module cache keeps one transform per file.
import React from "react";
import { registerServerAutoLazy } from "../../server-auto-lazy";

const [mode, pagePath, propsJson] = process.argv.slice(2);
if (mode === "server-prod") registerServerAutoLazy({ enabled: true });
else if (mode === "server-dev") registerServerAutoLazy({ enabled: false });
else if (mode !== "plain") throw new Error(`unknown mode ${mode}`);

const props = JSON.parse(propsJson || "{}");
const { renderDocument } = await import("../../../web/layout");
const Page = (await import(pagePath!)).default;
const html = await renderDocument({
  waitForAll: process.env.HYDRATION_WAIT_ALL === "1",
  title: "t",
  children: React.createElement(Page, props),
  bootProps: props,
  cssHref: "/x.css",
});
process.stdout.write(html);
