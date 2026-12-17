import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildClientGraph,
  buildServerTreeRootEntry,
  clientModuleIndex,
  createWebSourcePlugin,
  deriveClientModules,
  moduleExports,
  planClientBuild,
  readWebSources,
  serverTreeManifest,
  type SourceFiles,
} from "../build-client";
import { SERVER_TREE_ROUTES } from "../../src/lib/web/server-tree";

/**
 * Phase 2 of server component pages: the build side. A server-tree route's
 * page never ships; its client modules (found through server components) form
 * the registry the generated browser root decodes the payload with.
 */

const SERVER_PAGE: SourceFiles = {
  // The page: a server component. It imports a client column directly, and a
  // server component (Panel) that imports another client module.
  "src/web/shop/page.tsx":
    'import { Column } from "./Column";\nimport { Panel } from "./Panel";\nimport type { Data } from "./types";\nimport { format } from "./format";\n' +
    "export default async function Page() { return <><Column>{format(1)}</Column><Panel /></>; }\n",
  "src/web/shop/Column.tsx": '"use client";\nimport { useState } from "react";\nimport { Icon } from "./Icon";\nexport function Column({ children }) { useState(0); return <main><Icon />{children}</main>; }\n',
  "src/web/shop/Icon.tsx": '"use client";\nexport function Icon() { return <svg />; }\n',
  "src/web/shop/Panel.tsx": 'import { Toggle, Fancy } from "./Toggle";\nexport function Panel() { return <aside><Toggle /><Fancy /></aside>; }\n',
  "src/web/shop/Toggle.tsx":
    '"use client";\nimport { memo } from "react";\nexport function Toggle() { return <button />; }\nexport const Fancy = memo(function Fancy() { return <i />; });\nexport type ToggleProps = {};\n',
  "src/web/shop/format.ts": "export const format = (n: number) => `#${n}`;\n",
  "src/web/shop/types.ts": "export interface Data { a: string }\n",
};
const TREE_ROUTES = new Set(["shop"]);

describe("deriveClientModules", () => {
  test("finds client modules through server components and stops at each client module", () => {
    // Icon is only imported by a client module: browser code, not a reference.
    expect(deriveClientModules("src/web/shop/page.tsx", SERVER_PAGE)).toEqual([
      "src/web/shop/Column.tsx",
      "src/web/shop/Toggle.tsx",
    ]);
  });

  test("rejects a server-tree page that starts with \"use client\"", () => {
    const sources = { ...SERVER_PAGE, "src/web/shop/page.tsx": '"use client";\n' + SERVER_PAGE["src/web/shop/page.tsx"] };
    expect(() => deriveClientModules("src/web/shop/page.tsx", sources)).toThrow(/server-tree page, so it must not start with "use client"/);
  });
});

describe("moduleExports", () => {
  test("lists value exports, memo-wrapped ones included, and skips types", () => {
    expect(moduleExports(SERVER_PAGE["src/web/shop/Toggle.tsx"]!)).toEqual(["Fancy", "Toggle"]);
    expect(moduleExports("export default function A() {}\nexport async function b() {}\nconst c = 1, d = 2;\nexport { c, d as e, type F };\nexport class G {}\n"))
      .toEqual(["G", "b", "c", "default", "e"]);
    expect(moduleExports('export { x } from "./x";\n')).toEqual(["x"]);
  });

  test("lists re-exports, namespace re-exports, enums and abstract classes; rejects a bare export *", () => {
    expect(
      moduleExports(
        'export { A, default as B } from "./a";\nexport * as ns from "./n";\nexport enum E {}\nexport const enum F {}\nexport abstract class G {}\nexport type { T } from "./t";\n',
      ),
    ).toEqual(["A", "B", "E", "F", "G", "ns"]);
    expect(() => moduleExports('"use client";\nexport * from "./x";\n', "src/web/x/Y.tsx")).toThrow(
      /src\/web\/x\/Y\.tsx: "export \* from"/,
    );
  });

  test("reads exports from the code, never from comments, and counts every declarator", () => {
    const code =
      '"use client";\n// never use export default here; export * from "./x" is banned too\n' +
      "/* export function Ghost() {} */\nexport const A = 1, B = 2;\nexport function C() {}\n";
    expect(moduleExports(code)).toEqual(["A", "B", "C"]);
  });

  test("indexes every client module in src/web for the unregistered-component guard", () => {
    expect(clientModuleIndex(SERVER_PAGE).map((m) => m.file)).toEqual([
      "src/web/shop/Column.tsx",
      "src/web/shop/Icon.tsx",
      "src/web/shop/Toggle.tsx",
    ]);
  });
});

describe("server-tree routes in the client graph", () => {
  const route = () => buildClientGraph(SERVER_PAGE, { serverTreeRoutes: TREE_ROUTES }).routes.find((r) => r.routeDir === "shop")!;

  test("uses the client modules as the generated root's registry, with their exports", () => {
    const r = route();
    expect(r.serverTree).toBe(true);
    expect(r.entrySource).toBe("generated");
    expect(r.rootEntry).toBe("src/web/shop/__ClientRoot.tsx");
    expect(r.clientModules).toEqual([
      { file: "src/web/shop/Column.tsx", exports: ["Column"] },
      { file: "src/web/shop/Toggle.tsx", exports: ["Fancy", "Toggle"] },
    ]);
  });

  test("keeps the page and its server-only modules out of the browser closure", () => {
    const closure = route().clientClosure;
    expect(closure).toContain("src/web/shop/Column.tsx");
    expect(closure).toContain("src/web/shop/Icon.tsx");
    expect(closure).toContain("src/web/shop/Toggle.tsx");
    for (const serverOnly of ["src/web/shop/page.tsx", "src/web/shop/Panel.tsx", "src/web/shop/format.ts"]) {
      expect(closure).not.toContain(serverOnly);
    }
  });

  test("the generated root imports namespaces into a registry and decodes props.__tree", () => {
    const plan = planClientBuild(buildClientGraph(SERVER_PAGE, { serverTreeRoutes: TREE_ROUTES }), "/tmp/staging");
    const item = plan.find((p) => p.routeDir === "shop")!;
    const root = item.generated!.source;
    // The wrapper (the entry) and the generated root never share a path: the
    // wrapper would import itself and nothing would hydrate.
    expect(item.wrapperRel).toBe("shop/__ClientRoot.tsx");
    expect(item.generated!.rel).toBe("shop/__ClientRoot.module.tsx");
    expect(item.generated!.rel).not.toBe(item.wrapperRel);
    expect(root).toContain(`import { decodePayload } from ${JSON.stringify(resolve(process.cwd(), "src/lib/web/server-tree.ts"))};`);
    expect(root).toContain(`import * as __client0__ from ${JSON.stringify(resolve(process.cwd(), "src/web/shop/Column.tsx"))};`);
    expect(root).toContain('"src/web/shop/Column.tsx#Column": __client0__["Column"],');
    // The memo-wrapped export is registered like any other.
    expect(root).toContain('"src/web/shop/Toggle.tsx#Fancy": __client1__["Fancy"],');
    expect(root).toContain("return decodePayload((props.__tree ?? null) as never, registry);");
    // No default imports (the build's import transform keys on those) and never the hazard word.
    expect(root).not.toMatch(/^import \w+ from/m);
    expect(root.toLowerCase()).not.toContain("lazy");
    // The wrapper hydrates the generated root, as for any generated entry.
    expect(item.wrapperSource).toContain(`import RootEntry from ${JSON.stringify(resolve("/tmp/staging", "shop/__ClientRoot.module.tsx"))};`);
  });

  test("buildServerTreeRootEntry with no client modules still renders the payload", () => {
    const { generatedSource } = buildServerTreeRootEntry("plain", []);
    expect(generatedSource).toContain("export const registry = {\n};");
    expect(generatedSource).toContain("decodePayload(");
  });

  test("the server-tree manifest lists each server-tree route's registry and every client module", () => {
    const manifest = serverTreeManifest(buildClientGraph(SERVER_PAGE, { serverTreeRoutes: TREE_ROUTES }), SERVER_PAGE);
    expect(manifest.routes).toEqual({
      shop: [
        { file: "src/web/shop/Column.tsx", exports: ["Column"] },
        { file: "src/web/shop/Toggle.tsx", exports: ["Fancy", "Toggle"] },
      ],
    });
    expect(manifest.clients.map((m) => m.file)).toEqual([
      "src/web/shop/Column.tsx",
      "src/web/shop/Icon.tsx",
      "src/web/shop/Toggle.tsx",
    ]);
    // Off the list, a route contributes nothing.
    expect(serverTreeManifest(buildClientGraph(SERVER_PAGE, { serverTreeRoutes: new Set() }), SERVER_PAGE).routes).toEqual({});
  });

  test("A1: /my/addon is a server-tree route whose registry is exactly its two client columns", () => {
    expect([...SERVER_TREE_ROUTES]).toEqual(["my/addon"]);
    const addon = buildClientGraph(readWebSources()).routes.find((r) => r.routeDir === "my/addon")!;
    expect(addon.serverTree).toBe(true);
    expect(addon.rootEntry).toBe("src/web/my/addon/__ClientRoot.tsx");
    expect(addon.clientModules).toEqual([
      { file: "src/web/my/addon/MainColumn.tsx", exports: ["MainColumn", "default"] },
      { file: "src/web/my/addon/RightColumn.tsx", exports: ["RightColumn", "default"] },
    ]);
  });

  test("A2: the page stays out of /my/addon's browser closure; the layout and its hook are in", () => {
    const closure = buildClientGraph(readWebSources()).routes.find((r) => r.routeDir === "my/addon")!.clientClosure;
    expect(closure).not.toContain("src/web/my/addon/page.tsx");
    expect(closure).toContain("src/web/my/addon/layout.tsx");
    expect(closure).toContain("src/web/my/layout.tsx");
    expect(closure).toContain("src/web/my/addon/use-addon-resize.ts");
  });

  test("A3: the other 15 client routes are exactly as before /my/addon moved (snapshot taken before)", () => {
    const now = Object.fromEntries(
      buildClientGraph(readWebSources())
        .routes.filter((r) => r.routeDir !== "my/addon")
        .map((r) => [r.routeDir, { rootEntry: r.rootEntry, entrySource: r.entrySource, layouts: r.layouts }]),
    );
    expect(now).toEqual({
      "claude-login": { rootEntry: "src/web/claude-login/ClaudeLoginApp.client.tsx", entrySource: "derived", layouts: [] },
      "my/notifications": { rootEntry: "src/web/my/notifications/NotificationsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/project/[name]": { rootEntry: "src/web/my/project/[name]/ProjectExec.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/project/[name]/config": { rootEntry: "src/web/my/project/[name]/config/ProjectConfig.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/projects": { rootEntry: "src/web/my/projects/ProjectsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule": { rootEntry: "src/web/my/schedule/ScheduleApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule/[id]": { rootEntry: "src/web/my/schedule/[id]/ScheduleDetail.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule/add": { rootEntry: "src/web/my/schedule/add/ScheduleAddPage.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/session/[name]": { rootEntry: "src/web/my/session/[name]/SessionView.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/sessions": { rootEntry: "src/web/my/sessions/SessionsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/terminal/[jobId]": { rootEntry: "src/web/my/terminal/[jobId]/TerminalApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/trash": { rootEntry: "src/web/my/trash/TrashPage.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/tunnel": { rootEntry: "src/web/my/tunnel/TunnelApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/uploads": { rootEntry: "src/web/my/uploads/UploadsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "passkey": { rootEntry: "src/web/passkey/PasskeyApp.client.tsx", entrySource: "derived", layouts: [] },
    });
  });
});

describe("A4: the real /my/addon build output (needs a current bun run build:client)", () => {
  const DIST = join(import.meta.dir, "../../public/dist");
  const entry = () => readFileSync(join(DIST, "my/addon/__ClientRoot.js"), "utf8");

  test("the manifest points at the generated entry and the server manifest lists its registry", () => {
    const manifest = JSON.parse(readFileSync(join(DIST, "client-manifest.json"), "utf8"));
    expect(manifest["my/addon"]).toEqual([expect.stringMatching(/^\/dist\/my\/addon\/__ClientRoot\.js\?v=\w+$/)]);
    const tree = JSON.parse(readFileSync(join(DIST, "server-tree.json"), "utf8"));
    expect(tree.routes["my/addon"]).toEqual(buildClientGraph(readWebSources()).routes.find((r) => r.routeDir === "my/addon")!.clientModules);
    expect(existsSync(join(DIST, "my/addon/page.js"))).toBe(false);
  });

  test("the entry decodes the payload with both registry ids and carries none of the server page", () => {
    const code = entry();
    expect(code).toContain("src/web/my/addon/MainColumn.tsx#MainColumn");
    expect(code).toContain("src/web/my/addon/RightColumn.tsx#RightColumn");
    expect(code).toContain("__tree");
    for (const serverOnly of ["AddonPage", "addonTitles", "loadData", "searchParams", "async function"]) {
      expect(code).not.toContain(serverOnly);
    }
  });
});

describe("server-only exports never reach the browser bundle", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test("a client-entry page's loadData and its imports are stripped by the bundler plugin", async () => {
    const root = mkdtempSync(join(tmpdir(), "ucc-strip-"));
    dirs.push(root);
    const pageDir = join(root, "src", "web", "shop");
    mkdirSync(pageDir, { recursive: true });
    const page = join(pageDir, "page.tsx");
    writeFileSync(
      page,
      '"use client";\nimport { readFileSync } from "node:fs";\nexport const clientEntry = "./page";\n' +
        'export async function loadData() { return { secret: readFileSync("/etc/hosts", "utf8") }; }\n' +
        "export default function Page(props: { secret?: string }) { return <p>{props.secret}</p>; }\n",
    );
    const graph = { routes: [{ pageFile: "src/web/shop/page.tsx", boundaries: ["src/web/shop/page.tsx"] }] };
    const result = await Bun.build({
      entrypoints: [page],
      target: "browser",
      external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime"],
      plugins: [createWebSourcePlugin({ graph: graph as never, sources: {}, transformImports: false, root })],
    });
    expect(result.success).toBe(true);
    const out = await result.outputs[0]!.text();
    expect(out).toContain("function Page");
    expect(out).not.toContain("loadData");
    expect(out).not.toContain("readFileSync");
    expect(out).not.toContain("node:fs");
    expect(out).not.toContain("/etc/hosts");
  });
});
