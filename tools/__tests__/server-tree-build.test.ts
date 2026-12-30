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
  isServerTreePage,
  moduleExports,
  planClientBuild,
  readLibSources,
  readWebSources,
  serverTreeManifest,
  type SourceFiles,
} from "../build-client";
import { inTurn } from "../../src/lib/__tests__/named-cases";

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

describe("deriveClientModules", () => {
  test("a page's client modules are found through server components; a \"use client\" page is refused", () => inTurn({
    "finds client modules through server components and stops at each client module": () => {
      // Icon is only imported by a client module: browser code, not a reference.
      expect(deriveClientModules("src/web/shop/page.tsx", SERVER_PAGE)).toEqual([
        "src/web/shop/Column.tsx",
        "src/web/shop/Toggle.tsx",
      ]);
    },
    "a type import is no reference": () => {
      const sources = { ...SERVER_PAGE, "src/web/shop/page.tsx": 'import type { Icon } from "./Icon";\n' + SERVER_PAGE["src/web/shop/page.tsx"] };
      expect(deriveClientModules("src/web/shop/page.tsx", sources)).not.toContain("src/web/shop/Icon.tsx");
    },
    "rejects a server-tree page that starts with \"use client\"": () => {
      const sources = { ...SERVER_PAGE, "src/web/shop/page.tsx": '"use client";\n' + SERVER_PAGE["src/web/shop/page.tsx"] };
      expect(() => deriveClientModules("src/web/shop/page.tsx", sources)).toThrow(/server-tree page, so it must not start with "use client"/);
    },
  }));
});

describe("isServerTreePage", () => {
  const page = "src/web/shop/page.tsx";
  const withPage = (code: string): SourceFiles => ({ ...SERVER_PAGE, [page]: code });

  test("isServerTreePage: reaches \"use client\" modules, and has no client-entry marker in its code", () => inTurn({
    "a page reaching \"use client\" modules, with no client-entry marker, is a server component": () => {
      expect(isServerTreePage(page, SERVER_PAGE)).toBe(true);
    },
    "a page exporting loadData is a client-entry page": () => {
      expect(isServerTreePage(page, withPage("export function loadData() { return {}; }\n" + SERVER_PAGE[page]))).toBe(false);
      expect(isServerTreePage(page, withPage("export const loadData = async () => ({});\n" + SERVER_PAGE[page]))).toBe(false);
    },
    "\"use client\" is the only boundary: a *.client.tsx name is no signal either way": () => {
      const app = '"use client";\nexport default function ShopApp() { return <div />; }\n';
      const page_ = 'import App from "./ShopApp.client";\nexport default function Page() { return <App />; }\n';
      // A directive-bearing *.client.tsx is just a client module: the page is a server component.
      expect(isServerTreePage(page, { ...withPage(page_), "src/web/shop/ShopApp.client.tsx": app })).toBe(true);
      // Without the directive, *.client.tsx is server code: nothing client is reached.
      expect(isServerTreePage(page, { ...withPage(page_), "src/web/shop/ShopApp.client.tsx": app.replace('"use client";\n', "") })).toBe(false);
    },
    "a page declaring clientEntry is a client-entry page": () => {
      expect(isServerTreePage(page, withPage('export const clientEntry = "./Column";\n' + SERVER_PAGE[page]))).toBe(false);
    },
    "a page reaching no \"use client\" module is server-only, and a \"use client\" page is not a server page": () => {
      expect(isServerTreePage(page, withPage("export default function Page() { return <p>hi</p>; }\n"))).toBe(false);
      expect(isServerTreePage(page, withPage('"use client";\n' + SERVER_PAGE[page]))).toBe(false);
    },
    "the comment or a string mentioning loadData does not make a client-entry page": () => {
      expect(isServerTreePage(page, withPage("// no loadData here\nconst s = \"export function loadData\";\n" + SERVER_PAGE[page]))).toBe(true);
    },
  }));
});

describe("moduleExports", () => {
  test("moduleExports: every value export by name, from the code only; a bare export * is refused", () => inTurn({
    "lists value exports, memo-wrapped ones included, and skips types": () => {
      expect(moduleExports(SERVER_PAGE["src/web/shop/Toggle.tsx"]!)).toEqual(["Fancy", "Toggle"]);
      expect(moduleExports("export default function A() {}\nexport async function b() {}\nconst c = 1, d = 2;\nexport { c, d as e, type F };\nexport class G {}\n"))
        .toEqual(["G", "b", "c", "default", "e"]);
      expect(moduleExports('export { x } from "./x";\n')).toEqual(["x"]);
    },
    "lists re-exports, namespace re-exports, enums and abstract classes; rejects a bare export *": () => {
      expect(
        moduleExports(
          'export { A, default as B } from "./a";\nexport * as ns from "./n";\nexport enum E {}\nexport const enum F {}\nexport abstract class G {}\nexport type { T } from "./t";\n',
        ),
      ).toEqual(["A", "B", "E", "F", "G", "ns"]);
      expect(() => moduleExports('"use client";\nexport * from "./x";\n', "src/web/x/Y.tsx")).toThrow(
        /src\/web\/x\/Y\.tsx: "export \* from"/,
      );
    },
    "reads exports from the code, never from comments, and counts every declarator": () => {
      const code =
        '"use client";\n// never use export default here; export * from "./x" is banned too\n' +
        "/* export function Ghost() {} */\nexport const A = 1, B = 2;\nexport function C() {}\n";
      expect(moduleExports(code)).toEqual(["A", "B", "C"]);
    },
  }));

  test("indexes every client module in src/web for the unregistered-component guard", () => {
    expect(clientModuleIndex(SERVER_PAGE).map((m) => m.file)).toEqual([
      "src/web/shop/Column.tsx",
      "src/web/shop/Icon.tsx",
      "src/web/shop/Toggle.tsx",
    ]);
  });
});

describe("H1: \"use client\" modules in src/lib are server-tree boundaries", () => {
  // A server page in src/web imports a src/lib client component directly, and
  // a src/lib server component that imports another src/lib client module.
  const WEB: SourceFiles = {
    "src/web/shop/page.tsx":
      'import { Rail } from "../../lib/web/Rail";\nimport { Shelf } from "../../lib/web/Shelf";\n' +
      "export default function Page() { return <><Rail /><Shelf /></>; }\n",
  };
  const LIB: SourceFiles = {
    "src/lib/web/Rail.tsx": '"use client";\nimport { useState } from "react";\nexport function Rail() { useState(0); return <nav />; }\nexport default Rail;\n',
    "src/lib/web/Shelf.tsx": 'import { Item } from "./Item";\nexport function Shelf() { return <ul><Item /></ul>; }\n',
    "src/lib/web/Item.tsx": '"use client";\nimport { useRef } from "react";\nexport function Item() { useRef(null); return <li />; }\n',
    // Never a route, even if a page.tsx sits in src/lib.
    "src/lib/web/page.tsx": 'import { Rail } from "./Rail";\nexport default function Page() { return <Rail />; }\n',
    // A hook module no route reaches: src/lib is not part of the hook check.
    "src/lib/web/use-thing.ts": 'import { useState } from "react";\nexport function useThing() { return useState(0); }\n',
  };

  test("src/lib client modules are in the page's registry and the app-wide index", () => inTurn({
    "the page's registry holds the src/lib client modules, reached directly and through a src/lib server component": () => {
      const graph = buildClientGraph(WEB, LIB);
      const shop = graph.routes.find((r) => r.routeDir === "shop")!;
      expect(shop.serverTree).toBe(true);
      expect(shop.clientModules).toEqual([
        { file: "src/lib/web/Item.tsx", exports: ["Item"] },
        { file: "src/lib/web/Rail.tsx", exports: ["Rail", "default"] },
      ]);
      // The generated browser root registers them by the same ids.
      const root = buildServerTreeRootEntry("shop", shop.clientModules!).generatedSource!;
      expect(root).toContain('"src/lib/web/Rail.tsx#Rail"');
      expect(root).toContain('"src/lib/web/Item.tsx#Item"');
    },
    "the app-wide index lists src/lib client modules beside src/web's": () => {
      expect(serverTreeManifest(buildClientGraph(WEB, LIB), WEB, LIB).clients.map((m) => m.file)).toEqual([
        "src/lib/web/Item.tsx",
        "src/lib/web/Rail.tsx",
      ]);
    },
  }));

  test("src/lib adds no route and no hook error; without it the page reaches nothing client", () => inTurn({
    "no src/lib module becomes a route or trips the hook check": () => {
      const graph = buildClientGraph(WEB, LIB);
      expect(graph.routes.map((r) => r.routeDir)).toEqual(["shop"]);
      expect(graph.serverOnlyPages).toEqual([]);
      expect(graph.hooksOutsideGraph).toEqual([]);
      expect(graph.orphanClientFiles).toEqual([]);
      expect(Object.keys(serverTreeManifest(graph, WEB, LIB).pages!)).toEqual(["shop"]);
    },
    "without src/lib sources the page reaches nothing client (the old src/web-only walk)": () => {
      expect(buildClientGraph(WEB).routes).toEqual([]);
      expect(buildClientGraph(WEB).serverOnlyPages).toEqual(["src/web/shop/page.tsx"]);
    },
  }));

  test("readLibSources reads src/lib without its tests", () => {
    const lib = readLibSources();
    // A real "use client" module that lives in src/lib (SideBarColumn moved to addon/, M1).
    expect(lib["src/lib/web/nav-links.tsx"]).toContain("use client");
    expect(Object.keys(lib).some((f) => f.includes("/__tests__/"))).toBe(false);
    expect(Object.keys(lib).every((f) => f.startsWith("src/lib/"))).toBe(true);
  });
});

describe("server-tree routes in the client graph", () => {
  let real: ReturnType<typeof buildClientGraph> | undefined;
  const realGraph = () => (real ??= buildClientGraph(readWebSources(), readLibSources()));
  const route = () => buildClientGraph(SERVER_PAGE).routes.find((r) => r.routeDir === "shop")!;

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

  test("the generated root decodes the payload with its registry, also an empty one", () => inTurn({
    "the generated root imports namespaces into a registry and decodes props.__tree": () => {
      const plan = planClientBuild(buildClientGraph(SERVER_PAGE), "/tmp/staging");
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
    },
    "buildServerTreeRootEntry with no client modules still renders the payload": () => {
      const { generatedSource } = buildServerTreeRootEntry("plain", []);
      expect(generatedSource).toContain("export const registry = {\n};");
      expect(generatedSource).toContain("decodePayload(");
    },
  }));

  test("the server-tree manifest lists each server-tree route's registry and every client module", () => {
    const manifest = serverTreeManifest(buildClientGraph(SERVER_PAGE), SERVER_PAGE);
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
    expect(manifest.pages).toEqual({ shop: "server-tree" });
    // A client-entry page contributes no registry, only its kind.
    const clientEntry = { ...SERVER_PAGE, "src/web/shop/page.tsx": "export async function loadData() { return {}; }\n" + SERVER_PAGE["src/web/shop/page.tsx"] };
    expect(serverTreeManifest(buildClientGraph(clientEntry), clientEntry)).toMatchObject({ routes: {}, pages: { shop: "client-entry" } });
  });

  test("the page index covers every page of the real tree, server-only ones included", () => {
    const sources = readWebSources();
    const pages = serverTreeManifest(realGraph(), sources, readLibSources()).pages!;
    const pageDirs = Object.keys(sources).filter((f) => /(^|\/)page\.tsx$/.test(f)).map((f) => f.replace(/^src\/web\//, "").replace(/\/page\.tsx$/, ""));
    expect(Object.keys(pages).sort()).toEqual(pageDirs.sort());
    expect(pages).toMatchObject({ "help": "server-only", "my/addon": "server-tree", "my/sessions": "client-entry" });
  });

  test("A1: a real server-tree route's registry is exactly its client modules", () => inTurn({
    "A1: /my/addon is a server-tree route whose registry is exactly its client modules": () => {
      // Every page without "use client" and off the client-entry API is a server component.
      expect(realGraph().routes.filter((r) => r.serverTree).map((r) => r.routeDir)).toEqual([
        "my/addon",
        "my/notifications",
        "my/see-desktop",
        "my/trash",
        "my/uploads",
      ]);
      const addon = realGraph().routes.find((r) => r.routeDir === "my/addon")!;
      expect(addon.serverTree).toBe(true);
      expect(addon.rootEntry).toBe("src/web/my/addon/__ClientRoot.tsx");
      expect(addon.clientModules).toEqual([
        // Phase 20 B: the page's human label for the way back ("Addon").
        { file: "src/web/my/ReturnLabel.tsx", exports: ["ReturnLabel", "default"] },
        { file: "src/web/my/addon/MainColumn.tsx", exports: ["MainColumn", "default"] },
        { file: "src/web/my/addon/RightColumn.tsx", exports: ["RightColumn", "default"] },
        // Phase 21 T5: the page's own left column, SideBarColumn, which lives
        // beside RightColumn since M1 (AppShell imports it for the default too).
        { file: "src/web/my/addon/SideBarColumn.tsx", exports: ["SideBarColumn", "default"] },
      ]);
    },
    "A1b: /my/see-desktop is a server-tree route reusing /my/addon's columns and layout": () => {
      const route = realGraph().routes.find((r) => r.routeDir === "my/see-desktop")!;
      expect(route.serverTree).toBe(true);
      expect(route.rootEntry).toBe("src/web/my/see-desktop/__ClientRoot.tsx");
      expect(route.layouts).toEqual(["src/web/my/layout.tsx", "src/web/my/see-desktop/layout.tsx"]);
      expect(route.clientModules).toEqual([
        { file: "src/web/my/addon/MainColumn.tsx", exports: ["MainColumn", "default"] },
        { file: "src/web/my/addon/RightColumn.tsx", exports: ["RightColumn", "default"] },
        { file: "src/web/my/see-desktop/DesktopCrumb.client.tsx", exports: ["DesktopCrumb"] },
        { file: "src/web/my/see-desktop/DesktopPanel.client.tsx", exports: ["DesktopPanel", "default"] },
      ]);
      expect(route.clientClosure).not.toContain("src/web/my/see-desktop/page.tsx");
    },
  }));

  test("A2: the page stays out of /my/addon's browser closure; the layout and its hook are in", () => {
    const closure = realGraph().routes.find((r) => r.routeDir === "my/addon")!.clientClosure;
    expect(closure).not.toContain("src/web/my/addon/page.tsx");
    expect(closure).toContain("src/web/my/addon/layout.tsx");
    expect(closure).toContain("src/web/my/layout.tsx");
    expect(closure).toContain("src/web/my/addon/use-addon-resize.ts");
  });

  test("A3: the loadData client routes are exactly as before /my/addon moved (snapshot taken before; + /my/sessions/new)", () => {
    const now = Object.fromEntries(
      realGraph()
        .routes.filter((r) => !r.serverTree)
        .map((r) => [r.routeDir, { rootEntry: r.rootEntry, entrySource: r.entrySource, layouts: r.layouts }]),
    );
    expect(now).toEqual({
      "claude-login": { rootEntry: "src/web/claude-login/ClaudeLoginApp.client.tsx", entrySource: "derived", layouts: [] },
      "my/project/[name]": { rootEntry: "src/web/my/project/[name]/ProjectExec.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/project/[name]/config": { rootEntry: "src/web/my/project/[name]/config/ProjectConfig.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/projects": { rootEntry: "src/web/my/projects/ProjectsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule": { rootEntry: "src/web/my/schedule/ScheduleApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule/[id]": { rootEntry: "src/web/my/schedule/[id]/ScheduleDetail.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/schedule/add": { rootEntry: "src/web/my/schedule/add/ScheduleAddPage.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/session/[name]": { rootEntry: "src/web/my/session/[name]/SessionView.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/sessions": { rootEntry: "src/web/my/sessions/SessionsApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/sessions/new": { rootEntry: "src/web/my/sessions/new/CreateSessionPage.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/terminal/[jobId]": { rootEntry: "src/web/my/terminal/[jobId]/TerminalApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "my/tunnel": { rootEntry: "src/web/my/tunnel/TunnelApp.client.tsx", entrySource: "derived", layouts: ["src/web/my/layout.tsx"] },
      "passkey": { rootEntry: "src/web/passkey/PasskeyApp.client.tsx", entrySource: "derived", layouts: [] },
    });
  });
});

describe("A4: the real /my/addon build output (needs a current bun run build:client)", () => {
  const DIST = join(import.meta.dir, "../../public/dist");
  const entry = () => readFileSync(join(DIST, "my/addon/__ClientRoot.js"), "utf8");

  test("A4: the built manifests and entry match the graph and carry none of the server page", () => inTurn({
    "the manifest points at the generated entry and the server manifest lists its registry": () => {
      const manifest = JSON.parse(readFileSync(join(DIST, "client-manifest.json"), "utf8"));
      expect(manifest["my/addon"]).toEqual([expect.stringMatching(/^\/dist\/my\/addon\/__ClientRoot\.js\?v=\w+$/)]);
      const tree = JSON.parse(readFileSync(join(DIST, "server-tree.json"), "utf8"));
      expect(tree.routes["my/addon"]).toEqual(
        buildClientGraph(readWebSources(), readLibSources()).routes.find((r) => r.routeDir === "my/addon")!.clientModules,
      );
      // The app-wide index lists src/lib's "use client" modules too.
      expect(tree.clients.map((m: { file: string }) => m.file)).toContain("src/web/my/addon/SideBarColumn.tsx");
      expect(existsSync(join(DIST, "my/addon/page.js"))).toBe(false);
    },
    "the entry decodes the payload with every registry id and carries none of the server page": () => {
      const code = entry();
      expect(code).toContain("src/web/my/addon/SideBarColumn.tsx#SideBarColumn");
      expect(code).toContain("src/web/my/addon/MainColumn.tsx#MainColumn");
      expect(code).toContain("src/web/my/addon/RightColumn.tsx#RightColumn");
      expect(code).toContain("__tree");
      for (const serverOnly of ["AddonPage", "addonTitles", "loadData", "searchParams", "async function"]) {
        expect(code).not.toContain(serverOnly);
      }
    },
  }));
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
