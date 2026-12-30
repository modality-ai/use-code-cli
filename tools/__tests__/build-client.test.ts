import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import React from "react";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bunMockModule, clearAllMocks } from "modality-bun-kit";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  buildClientGraph,
  buildManifest,
  buildPreloadManifest,
  versionManifest,
  buildRootEntry,
  derivePageBoundaries,
  hasUseClient,
  HYDRATE_CLIENT_REL,
  HYDRATE_CLIENT_SOURCE,
  planClientBuild,
  publishClientBuild,
  readWebSources,
  resolveHydrateClientSource,
  routeLayoutFiles,
  type SourceFiles,
} from "../build-client";
import { inTurn } from "../../src/lib/__tests__/named-cases";

const hydrateRoot = mock((_root: unknown, _element: unknown) => {});
const resolvedReactDomClient = Bun.resolveSync("react-dom/client", process.cwd() + "/");
let resetHydrateModule: (() => void) | undefined;
let resetHydrateModuleAbs: (() => void) | undefined;

const setUp = async () => {
  resetHydrateModule = await bunMockModule("react-dom/client", () => ({ hydrateRoot }), import.meta.dir);
  resetHydrateModuleAbs = await bunMockModule(resolvedReactDomClient, () => ({ hydrateRoot }), import.meta.dir);
};
beforeEach(setUp);

const tearDown = () => {
  resetHydrateModuleAbs?.();
  resetHydrateModule?.();
  resetHydrateModuleAbs = undefined;
  resetHydrateModule = undefined;
};
afterEach(tearDown);

const hydrateTestDir = mkdtempSync(join(process.cwd(), ".tmp-hydrate-test-"));
const hydrateTestPath = join(hydrateTestDir, "hydrate.ts");
writeFileSync(hydrateTestPath, resolveHydrateClientSource(process.cwd()));
const { hydrateClient } = await import(hydrateTestPath);
const { default: AppShell } = await import(resolve(process.cwd(), "src/lib/web/app-shell.tsx"));

afterAll(() => {
  clearAllMocks();
  rmSync(hydrateTestDir, { recursive: true, force: true });
});

const sources = readWebSources();

function clientModule(name: string): string {
  return `"use client";\n` +
    `import { useState } from "react";\n` +
    `export default function ${name}() {\n` +
    `  const [value] = useState(0);\n` +
    `  return <div>{value}</div>;\n` +
    `}\n`;
}

const twoBoundaryPage = "src/web/my/two/page.tsx";
const boundaryA = "src/web/my/two/A.client.tsx";
const boundaryB = "src/web/my/two/B.client.tsx";
const twoBoundarySources: SourceFiles = {
  [twoBoundaryPage]:
    `import React from "react";\n` +
    `import A from "./A.client";\n` +
    `import B from "./B.client";\n` +
    `export const clientEntry = ["./A.client", "./B.client"];\n` +
    `export default function Page() { return <><A /><B /></>; }\n`,
  [boundaryA]: clientModule("A"),
  [boundaryB]: clientModule("B"),
};

describe("hasUseClient", () => {
  test("hasUseClient: a leading directive in either quote style, nothing else", () => inTurn({
    "accepts a directive after line and block comments": () => {
      expect(hasUseClient('// header\n/* block\ncomment */\n"use client";\nimport "x";\n')).toBe(true);
    },
    "accepts both quote styles, with or without a semicolon": () => {
      expect(hasUseClient('"use client"\n')).toBe(true);
      expect(hasUseClient("'use client';\r\n")).toBe(true);
      expect(hasUseClient('#!/usr/bin/env bun\n"use client";\n')).toBe(true);
    },
    "rejects a directive after an import or inside a string": () => {
      expect(hasUseClient('import React from "react";\n"use client";\n')).toBe(false);
      expect(hasUseClient('const label = "use client";\n')).toBe(false);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("derivePageBoundaries", () => {
  test("the page's one direct client import, its declared one, or none", () => inTurn({
    "resolves one direct client import and ignores type imports": () => {
      const session = derivePageBoundaries("src/web/my/session/[name]/page.tsx", sources);
      expect(session).toEqual({
        boundaries: ["src/web/my/session/[name]/SessionView.client.tsx"],
        entrySource: "derived",
        serverOnly: false,
      });

      const projects = derivePageBoundaries("src/web/my/projects/page.tsx", sources);
      expect(projects.boundaries).toEqual(["src/web/my/projects/ProjectsApp.client.tsx"]);
    },
    "returns no boundaries for a server-only page": () => {
      expect(derivePageBoundaries("src/web/help/page.tsx", sources)).toEqual({
        boundaries: [],
        entrySource: "derived",
        serverOnly: true,
      });
    },
    "uses a declared path when there is no direct client import": () => {
      const declaredSources: SourceFiles = {
        "src/web/one/page.tsx":
          `export const clientEntry = "./One.client";\nexport default function Page() { return null; }\n`,
        "src/web/one/One.client.tsx": clientModule("One"),
      };
      expect(derivePageBoundaries("src/web/one/page.tsx", declaredSources)).toEqual({
        boundaries: ["src/web/one/One.client.tsx"],
        entrySource: "declared",
        serverOnly: false,
      });
    },
  }, async () => { await tearDown(); await setUp(); }));

  test("a missing, ambiguous or invalid client entry fails with the page's name", () => inTurn({
    "errors on zero matches without a declaration when the route has client files": () => {
      const stray: SourceFiles = {
        "src/web/stray/page.tsx": `import React from "react";\nexport default function Page() { return null; }\n`,
        "src/web/stray/Stray.client.tsx": clientModule("Stray"),
      };
      expect(derivePageBoundaries("src/web/stray/page.tsx", stray).serverOnly).toBe(true);
      expect(() => derivePageBoundaries("src/web/stray/page.tsx", stray, { requireBoundary: true }))
        .toThrow(/no client boundary on src\/web\/stray\/page\.tsx/);
      expect(() => buildClientGraph(stray)).toThrow(/src\/web\/stray\/page\.tsx/);
      expect(() => derivePageBoundaries("src/web/help/page.tsx", sources, { requireBoundary: true }))
        .toThrow(/help\/page\.tsx/);
    },
    "requires an ordered clientEntry array for multiple matches": () => {
      const withoutDeclaration: SourceFiles = { ...twoBoundarySources };
      delete withoutDeclaration[twoBoundaryPage];
      // loadData keeps it a client-entry page; without it, the page would be a
      // server component with both modules in its registry (isServerTreePage).
      withoutDeclaration[twoBoundaryPage] =
        `import A from "./A.client";\nimport B from "./B.client";\nexport function loadData() { return {}; }\nexport default function Page() { return null; }\n`;
      expect(() => derivePageBoundaries(twoBoundaryPage, withoutDeclaration)).toThrow(/A\.client.*B\.client/);
      expect(() => buildClientGraph(withoutDeclaration)).toThrow(/A\.client.*B\.client/);
      expect(derivePageBoundaries(twoBoundaryPage, twoBoundarySources).boundaries).toEqual([boundaryA, boundaryB]);
    },
    "rejects invalid declared entries": () => {
      const page = (entry: string) => ({
        "src/web/one/page.tsx": `export const clientEntry = ${entry};\n`,
        "src/web/one/One.client.tsx": clientModule("One"),
        "src/web/one/NoDirective.tsx": `export default function NoDirective() { return null; }\n`,
        "src/web/one/NoDefault.client.tsx": `"use client";\nexport const helper = 1;\n`,
      });
      expect(() => derivePageBoundaries("src/web/one/page.tsx", page('"./Missing.client"'))).toThrow(/does not resolve/);
      expect(() => derivePageBoundaries("src/web/one/page.tsx", page('"./NoDirective"'))).toThrow(/lacks "use client"/);
      expect(() => derivePageBoundaries("src/web/one/page.tsx", page('"./NoDefault.client"'))).toThrow(/default export/);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("buildClientGraph", () => {
  test("snapshots client routes and server-only pages", () => {
    const graph = buildClientGraph(sources);
    const routes = graph.routes.map((route) => [route.routeDir, route.rootEntry]);
    expect(routes).toContainEqual(["claude-login", "src/web/claude-login/ClaudeLoginApp.client.tsx"]);
    expect(routes).toContainEqual(["my/schedule/[id]", "src/web/my/schedule/[id]/ScheduleDetail.client.tsx"]);
    expect(routes).toContainEqual(["my/session/[name]", "src/web/my/session/[name]/SessionView.client.tsx"]);
    expect(routes).toContainEqual(["my/addon", "src/web/my/addon/__ClientRoot.tsx"]);
    expect(routes).toContainEqual(["passkey", "src/web/passkey/PasskeyApp.client.tsx"]);
    expect(new Set(graph.routes.map((route) => route.routeDir)).size).toBe(graph.routes.length);
    expect(graph.serverOnlyPages).toEqual(["src/web/design/page.tsx", "src/web/help/page.tsx"]);
    expect(graph.orphanClientFiles).toEqual([]);
    expect(graph.hooksOutsideGraph).toEqual([]);
  });

  test("keeps hook-using ChatInput as a leaf inside SessionView's closure", () => {
    const session = buildClientGraph(sources).routes.find((route) => route.routeDir === "my/session/[name]")!;
    expect(session.boundaries).toEqual(["src/web/my/session/[name]/SessionView.client.tsx"]);
    expect(session.clientClosure).toContain("src/web/my/session/[name]/ChatInput.client.tsx");
    expect(session.directiveLeaves).toEqual([]);

    const withDirective: SourceFiles = {
      ...sources,
      "src/web/my/session/[name]/ChatInput.client.tsx":
        `"use client";\n${sources["src/web/my/session/[name]/ChatInput.client.tsx"]}`,
    };
    const before = buildClientGraph(sources);
    const after = buildClientGraph(withDirective);
    expect(after.routes.find((route) => route.routeDir === "my/session/[name]")!.directiveLeaves).toEqual([
      "src/web/my/session/[name]/ChatInput.client.tsx",
    ]);
    expect(after.routes.map((route) => route.rootEntry)).toEqual(before.routes.map((route) => route.rootEntry));
    expect(buildManifest(after.routes)).toEqual(buildManifest(before.routes));
  });

  test("two boundaries get one generated root, in the declared order", () => inTurn({
    "builds a generated root and one manifest URL for two boundaries": () => {
      const graph = buildClientGraph(twoBoundarySources);
      expect(graph.routes).toHaveLength(1);
      const route = graph.routes[0]!;
      expect(route.entrySource).toBe("generated");
      expect(route.rootEntry).toBe("src/web/my/two/__ClientRoot.tsx");
      expect(route.boundaries).toEqual([boundaryA, boundaryB]);

      const root = buildRootEntry("my/two", route.boundaries);
      expect(root.generatedSource).toContain('import Boundary0 from "./A.client";');
      expect(root.generatedSource).toContain('import Boundary1 from "./B.client";');
      expect(root.generatedSource).toContain("<Boundary0 {...(props.boundaries?.[0] ?? {})} />");
      expect(root.generatedSource!.indexOf("Boundary0")).toBeLessThan(root.generatedSource!.indexOf("Boundary1"));
      expect(root.generatedSource!.indexOf('"./A.client"')).toBeLessThan(root.generatedSource!.indexOf('"./B.client"'));
      expect(buildManifest(graph.routes)).toEqual({ "my/two": ["/dist/my/two/__ClientRoot.js"] });
    },
    "declared array order controls generated root SSR order": () => {
      const reversed: SourceFiles = {
        ...twoBoundarySources,
        [twoBoundaryPage]:
          `import B from "./B.client";\nimport A from "./A.client";\n` +
          `export const clientEntry = ["./B.client", "./A.client"];\n` +
          `export default function Page() { return <><B /><A /></>; }\n`,
      };
      const info = derivePageBoundaries(twoBoundaryPage, reversed);
      const root = buildRootEntry("my/two", info.boundaries);
      expect(root.generatedSource!.indexOf('"./B.client"')).toBeLessThan(root.generatedSource!.indexOf('"./A.client"'));
    },
  }, async () => { await tearDown(); await setUp(); }));

  test("flags orphan client files and hooks outside the graph only", () => {
    const fixture: SourceFiles = {
      ...twoBoundarySources,
      "src/web/my/two/Orphan.client.tsx": `"use client";\nexport default function Orphan() { return null; }\n`,
      "src/web/outside/hooks.ts": `import { useState } from "react";\nexport function useThing() { const [x] = useState(1); return x; }\n`,
    };
    const graph = buildClientGraph(fixture);
    expect(graph.orphanClientFiles).toEqual(["src/web/my/two/Orphan.client.tsx"]);
    expect(graph.hooksOutsideGraph).toEqual(["src/web/outside/hooks.ts"]);
  });
});

describe("live build path", () => {
  test("no glob fallback remains and Bun.build entrypoints come only from graph routes", () => {
    const code = readFileSync(join(import.meta.dir, "..", "build-client.ts"), "utf8");
    expect(code).not.toContain("Bun.Glob");
    expect(code).not.toContain("entries.length");
    // src/lib sources only widen the server-tree walk (H1); the graph is still the only entry source.
    expect(code).toContain("buildClientGraph(sources, libSources)");
    expect(code).toContain("planClientBuild(graph");

    const graph = buildClientGraph(sources);
    const plan = planClientBuild(graph, "/tmp/staging");
    expect(plan.map((item) => item.wrapperRel).sort()).toEqual(
      graph.routes.map((route) => route.rootEntry.replace("src/web/", "")).sort(),
    );
    expect(plan.some((item) => item.wrapperRel.includes("ChatInput"))).toBe(false);
    expect(plan.some((item) => item.wrapperRel.includes("Orphan"))).toBe(false);
    expect(plan.every((item) => item.wrapperSource.includes("hydrateClient"))).toBe(true);

    const wrapper = plan[0]!.wrapperSource;
    expect(wrapper).toContain(
      `import RootEntry from ${JSON.stringify(resolve(process.cwd(), graph.routes[0]!.rootEntry))};`,
    );
    expect(wrapper).toContain(`import { hydrateClient } from "/tmp/staging/${HYDRATE_CLIENT_REL}";`);
    // Its build's token: AppShell imports it for navigation only from its own build (S3c).
    expect(wrapper).toContain(`export { SHELL_BUILD as __shellBuild__ } from "/tmp/staging/${HYDRATE_CLIENT_REL}";`);
    expect(wrapper).toContain('document.getElementById("__CLIENT_PROPS__")');
    expect(wrapper).toContain("JSON.parse");
    expect(wrapper).toContain(`hydrateClient(RootEntry, __client_props__, ${JSON.stringify(plan[0]!.routeDir)})`);
    expect(wrapper).toContain("autoHydrate !== false");
  });

  test("wrapper falls back safely on missing or invalid props and keeps the autoHydrate gate", () => {
    const graph = buildClientGraph(twoBoundarySources);
    const wrapper = planClientBuild(graph, "/tmp/staging")[0]!.wrapperSource;
    expect(wrapper).toContain('__client_props_el__.textContent || "{}"');
    expect(wrapper).toContain("catch {");
    expect(wrapper).toContain("__client_props__ = {};");
    expect(wrapper).toContain("__client_mod__.autoHydrate !== false");
    expect(wrapper).not.toContain("hydrateClient(__client_default__)");
    expect(wrapper).not.toContain("boundaries:");

    const generated = buildRootEntry("my/two", graph.routes[0]!.boundaries).generatedSource!;
    expect(generated).toContain("props.boundaries?.[0]");
    expect(generated).toContain("props.boundaries?.[1]");
  });

  test("multi-boundary plan stages one generated root importing original boundaries", () => {
    const graph = buildClientGraph(twoBoundarySources);
    const plan = planClientBuild(graph, "/tmp/staging");
    expect(plan).toHaveLength(1);
    expect(plan[0]!.wrapperRel).toBe("my/two/__ClientRoot.tsx");
    // Staged beside the wrapper, never at its path (the wrapper would import itself).
    expect(plan[0]!.generated!.rel).toBe("my/two/__ClientRoot.module.tsx");
    expect(plan[0]!.wrapperSource).toContain(`import RootEntry from ${JSON.stringify(resolve("/tmp/staging", "my/two/__ClientRoot.module.tsx"))};`);
    expect(plan[0]!.generated!.source).toContain(
      `import Boundary0 from ${JSON.stringify(resolve(process.cwd(), boundaryA))};`,
    );
    expect(plan[0]!.generated!.source).toContain(
      `import Boundary1 from ${JSON.stringify(resolve(process.cwd(), boundaryB))};`,
    );
    expect(Object.values(buildManifest(graph.routes))[0]).toHaveLength(1);
  });
});

describe("nested layouts on client routes", () => {
  const layoutSources: SourceFiles = {
    "src/web/layout.tsx": 'import { readFileSync } from "node:fs";\nexport default function Root({ children }) { return children; }\n',
    "src/web/shop/layout.tsx": "export default function Shop({ children }) { return <div data-layout=\"shop\">{children}</div>; }\n",
    "src/web/shop/cart/layout.tsx": "export default function Cart({ children }) { return <section>{children}</section>; }\n",
    "src/web/shop/cart/page.tsx": 'import Cart from "./Cart.client";\nexport default function Page() { return <Cart />; }\n',
    "src/web/shop/cart/Cart.client.tsx": '"use client";\nexport default function Cart() { return <p>cart</p>; }\n',
  };

  test("a client route's layouts are found outermost first and ship with it", () => inTurn({
    "finds layouts outermost first and never the root document layout": () => {
      expect(routeLayoutFiles("shop/cart", layoutSources)).toEqual(["src/web/shop/layout.tsx", "src/web/shop/cart/layout.tsx"]);
      expect(routeLayoutFiles("", layoutSources)).toEqual([]);
    },
    "puts the layouts in the route's client closure": () => {
      const route = buildClientGraph(layoutSources).routes.find((r) => r.routeDir === "shop/cart")!;
      expect(route.layouts).toEqual(["src/web/shop/layout.tsx", "src/web/shop/cart/layout.tsx"]);
      expect(route.clientClosure).toContain("src/web/shop/layout.tsx");
      expect(route.clientClosure).toContain("src/web/shop/cart/layout.tsx");
    },
  }, async () => { await tearDown(); await setUp(); }));

  test("the browser entry wraps the root entry in its layouts and exports the composed page", () => {
    const wrapper = planClientBuild(buildClientGraph(layoutSources), "/tmp/staging")[0]!.wrapperSource;
    expect(wrapper).toContain(`import __Layout0__ from ${JSON.stringify(resolve(process.cwd(), "src/web/shop/layout.tsx"))};`);
    expect(wrapper).toContain(`import __Layout1__ from ${JSON.stringify(resolve(process.cwd(), "src/web/shop/cart/layout.tsx"))};`);
    expect(wrapper).toContain("__h__(__Layout0__, null, __h__(__Layout1__, null, __h__(RootEntry, props)))");
    expect(wrapper).toContain('hydrateClient(__Page__, __client_props__, "shop/cart")');
    expect(wrapper).toContain("export default __Page__;");
    // Every import comes before the first statement.
    const lines = wrapper.split("\n");
    const lastImport = lines.findLastIndex((line) => line.startsWith("import "));
    expect(lines.slice(0, lastImport + 1).every((line) => line.startsWith("import "))).toBe(true);
  });

  test("strips a client-entry page's loadData and its server imports from the client closure", () => {
    const sources: SourceFiles = {
      "src/web/shop/cart/page.tsx":
        '"use client";\nimport { readFileSync } from "node:fs";\nimport { secret } from "./server-only";\nimport { Row } from "./Row";\n' +
        'export const clientEntry = "./page";\n' +
        'export async function loadData() { return { a: readFileSync("/x", "utf8") + secret }; }\n' +
        "export default function Page(props) { return <Row>{props.a}</Row>; }\n",
      "src/web/shop/cart/server-only.ts": 'export const secret = "s";\n',
      "src/web/shop/cart/Row.tsx": "export function Row({ children }) { return <p>{children}</p>; }\n",
    };
    const route = buildClientGraph(sources).routes.find((r) => r.routeDir === "shop/cart")!;
    expect(route.clientClosure).toContain("src/web/shop/cart/Row.tsx");
    expect(route.clientClosure).not.toContain("src/web/shop/cart/server-only.ts");
  });

  test("server-only code in what ships to the browser fails the build", () => inTurn({
    "fails the build when a client-entry page uses server-only code outside loadData": () => {
      const sources: SourceFiles = {
        "src/web/shop/cart/page.tsx":
          '"use client";\nimport { readFileSync } from "node:fs";\nexport const clientEntry = "./page";\n' +
          "export async function loadData() { return {}; }\n" +
          'export default function Page() { return <p>{readFileSync("/x", "utf8")}</p>; }\n',
      };
      expect(() => buildClientGraph(sources)).toThrow(/ships to the browser but imports server-only "node:fs" outside loadData/);
    },
    "fails the build when a client-route layout imports server-only code": () => {
      const bad = { ...layoutSources, "src/web/shop/layout.tsx": 'import { readFileSync } from "node:fs";\nexport default function Shop({ children }) { return children; }\n' };
      expect(() => buildClientGraph(bad)).toThrow(/layout src\/web\/shop\/layout\.tsx wraps client route shop\/cart but imports server-only "node:fs"/);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

/** The AppShell element inside the StrictMode root element hydrateClient passes. */
const shellOf = (strict: any) => {
  expect(strict.type).toBe(React.StrictMode);
  return strict.props.children;
};

describe("hydrateClient (generated)", () => {
  const originalDocument = globalThis.document;

  const setUp2 = () => {
    hydrateRoot.mockClear();
  };
  beforeEach(setUp2);

  const tearDown2 = () => {
    (globalThis as any).document = originalDocument;
  };
  afterEach(tearDown2);

  function setDocument(root: unknown): void {
    (globalThis as any).document = {
      getElementById: (id: string) => (id === "root" ? root : null),
    };
  }

  test("hydrates the page inside AppShell, with or without props", () => inTurn({
    "hydrates the page inside AppShell with its props and route key": () => {
      const root = { id: "root" };
      setDocument(root);
      const Component = () => null;
      const props = { name: "demo", boundaries: [{ compact: true }] };

      hydrateClient(Component, props, "my/session/[name]");

      expect(hydrateRoot).toHaveBeenCalledTimes(1);
      const [gotRoot, strict] = hydrateRoot.mock.calls[0]! as [unknown, any];
      expect(gotRoot).toBe(root);
      // The whole client tree runs in StrictMode, around the same AppShell element.
      expect(strict.type).toBe(React.StrictMode);
      const element = strict.props.children;
      expect(element.type).toBe(AppShell);
      expect(element.props.Component).toBe(Component);
      expect(element.props.props).toEqual(props);
      expect(element.props.themePath).toBe("my/session/[name]");
    },
    "keeps prop-less calls working": () => {
      const root = { id: "root" };
      setDocument(root);

      hydrateClient(() => null);

      expect(hydrateRoot).toHaveBeenCalledTimes(1);
      expect(shellOf(hydrateRoot.mock.calls[0]![1]).props.props).toBeUndefined();
      expect(shellOf(hydrateRoot.mock.calls[0]![1]).props.themePath).toBe("");
    },
  }, async () => { await tearDown2(); await tearDown(); await setUp(); await setUp2(); }));

  test("does nothing without a document or a #root", () => inTurn({
    "does nothing (no throw) when document is undefined": () => {
      (globalThis as any).document = undefined;
      expect(() => hydrateClient(() => null as any)).not.toThrow();
      expect(hydrateRoot).not.toHaveBeenCalled();
    },
    "does nothing (no throw) when there is no #root element": () => {
      setDocument(null);
      expect(() => hydrateClient(() => null as any)).not.toThrow();
      expect(hydrateRoot).not.toHaveBeenCalled();
    },
  }, async () => { await tearDown2(); await tearDown(); await setUp(); await setUp2(); }));

  test("each root element is hydrated once, by whichever build comes first", () => inTurn({
    "does not hydrate the same root twice": () => {
      const root = { id: "root" };
      setDocument(root);
      const Component = () => null;

      hydrateClient(Component, { name: "first" });
      hydrateClient(Component, { name: "second" });

      expect(hydrateRoot).toHaveBeenCalledTimes(1);
      expect(shellOf(hydrateRoot.mock.calls[0]![1]).props.props).toEqual({ name: "first" });
    },
    "a second build's copy of the module never re-hydrates a root the first copy hydrated": async () => {
      // S3c: after a rebuild, a route bundle imported by in-app navigation brings
      // the NEW build's hydrate chunk: a fresh module instance with its own state.
      // The old guard lived in that state, so the copy hydrated #root again with
      // window.location already pushed to the new page, against the DOM of the
      // page being left (NavLinks: aria-current on Notifications vs Uploads).
      const otherBuildDir = mkdtempSync(join(process.cwd(), ".tmp-hydrate-other-build-"));
      try {
        let source = resolveHydrateClientSource(process.cwd());
        // Every module of the other build is its own copy, not only this one.
        const shellBuildAbs = resolve(process.cwd(), "src/lib/web/shell-build.ts");
        if (source.includes(JSON.stringify(shellBuildAbs))) {
          const copy = join(otherBuildDir, "shell-build.ts");
          writeFileSync(copy, readFileSync(shellBuildAbs, "utf8"));
          source = source.replace(JSON.stringify(shellBuildAbs), JSON.stringify(copy));
        }
        const otherPath = join(otherBuildDir, "hydrate.ts");
        writeFileSync(otherPath, source);
        const other = await import(otherPath);
        expect(other.hydrateClient).not.toBe(hydrateClient);

        const root = { id: "root" };
        setDocument(root);
        hydrateClient(() => null, { name: "first" });
        other.hydrateClient(() => null, { name: "second" });

        expect(hydrateRoot).toHaveBeenCalledTimes(1);
        expect(shellOf(hydrateRoot.mock.calls[0]![1]).props.props).toEqual({ name: "first" });
      } finally {
        rmSync(otherBuildDir, { recursive: true, force: true });
      }
    },
    "hydrates a replacement root element": () => {
      setDocument({ id: "old-root" });
      hydrateClient(() => null);
      setDocument({ id: "new-root" });
      hydrateClient(() => null);

      expect(hydrateRoot).toHaveBeenCalledTimes(2);
    },
  }, async () => { await tearDown2(); await tearDown(); await setUp(); await setUp2(); }));
});

describe("buildManifest", () => {
  test("buildManifest: one URL per route dir, duplicates rejected", () => inTurn({
    "emits one URL per route dir, preserving bracketed directories": () => {
      const graph = buildClientGraph(sources);
      const manifest = buildManifest(graph.routes);
      expect(Object.keys(manifest)).toHaveLength(graph.routes.length);
      expect(Object.values(manifest).every((urls) => urls.length === 1)).toBe(true);
      expect(manifest["my/schedule/[id]"]).toEqual(["/dist/my/schedule/[id]/ScheduleDetail.client.js"]);
      expect(manifest["my/session/[name]"]).toEqual(["/dist/my/session/[name]/SessionView.client.js"]);
      expect(manifest["my/tunnel"]).toEqual(["/dist/my/tunnel/TunnelApp.client.js"]);
      expect(Object.values(manifest).flat().some((url) => url.endsWith("/index.js"))).toBe(false);
    },
    "rejects duplicate route dirs": () => {
      const route = { routeDir: "my/tunnel", rootEntry: "src/web/my/tunnel/TunnelApp.client.tsx" };
      expect(() => buildManifest([route, route])).toThrow(/duplicate client route dir/);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("buildPreloadManifest", () => {
  test("lists entry dependency chunks in dependency order", () => {
    const manifest = { demo: ["/dist/demo/App.js"] };
    const metafile = {
      outputs: {
        "./demo/App.js": {
          bytes: 1,
          inputs: {},
          exports: [],
          imports: [{ path: "./chunk-a.js", kind: "import-statement" }],
        },
        "./chunk-a.js": {
          bytes: 1,
          inputs: {},
          exports: [],
          imports: [{ path: "./chunk-b.js", kind: "import-statement" }],
        },
        "./chunk-b.js": { bytes: 1, inputs: {}, exports: [], imports: [] },
      },
    } as any;
    expect(buildPreloadManifest(metafile, manifest)).toEqual({ demo: ["/dist/chunk-a.js", "/dist/chunk-b.js"] });
  });
});

describe("versionManifest", () => {
  const manifest = { "my/a": ["/dist/my/a/A.client.js"], "my/b": ["/dist/my/b/B.client.js"] };
  const files: Record<string, string> = { "/dist/my/a/A.client.js": "export const a = 1;", "/dist/my/b/B.client.js": "export const b = 2;" };
  const read = (url: string) => (url in files ? new TextEncoder().encode(files[url]) : null);

  test("entry URLs carry a hash of their content; an unreadable file stays bare", () => inTurn({
    "adds a content-hash query to every entry URL": () => {
      const v = versionManifest(manifest, read);
      expect(v["my/a"]![0]).toMatch(/^\/dist\/my\/a\/A\.client\.js\?v=[0-9a-z]+$/);
      expect(v["my/b"]![0]).toMatch(/^\/dist\/my\/b\/B\.client\.js\?v=[0-9a-z]+$/);
    },
    "is stable for the same bytes and changes when the entry changes": () => {
      const one = versionManifest(manifest, read)["my/a"]![0];
      expect(versionManifest(manifest, read)["my/a"]![0]).toBe(one);
      files["/dist/my/a/A.client.js"] = "export const a = 2;";
      expect(versionManifest(manifest, read)["my/a"]![0]).not.toBe(one);
    },
    "leaves a URL bare when its file cannot be read, and never mutates the input": () => {
      const v = versionManifest({ "my/x": ["/dist/my/x/X.client.js"] }, read);
      expect(v["my/x"]).toEqual(["/dist/my/x/X.client.js"]);
      expect(manifest["my/a"]).toEqual(["/dist/my/a/A.client.js"]);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("publishClientBuild", () => {
  let dir: string;
  const setUp3 = () => {
    dir = mkdtempSync(join(tmpdir(), "publish-client-"));
  };
  beforeEach(setUp3);
  const tearDown3 = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  afterEach(tearDown3);

  function put(rel: string, content: string): void {
    const file = join(dir, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }

  test("publishing replaces the old bundle and leaves other assets alone", () => inTurn({
    "swaps in the new bundle, drops stale client artifacts, keeps build-css assets": () => {
      put("out/my/page.js", "old page");
      put("out/my/page.js.gz", "old gz");
      put("out/chunk-old.js", "old chunk");
      put("out/chunk-old.js.gz", "old chunk gz");
      put("out/client-build.json", "{}");
      put("out/client-preloads.json", "{}");
      put("out/client-metafile.json", "{}");
      put("out/client-manifest.json", "{}");
      put("out/manifest.json", "css manifest");
      put("out/index.css", "css");
      put("staged/my/page.js", "new page");
      put("staged/chunk-new.js", "new chunk");

      publishClientBuild(join(dir, "staged"), join(dir, "out"), { keepMetafile: false, keepPreloads: false });

      const out = (rel: string) => join(dir, "out", rel);
      expect(readFileSync(out("my/page.js"), "utf8")).toBe("new page");
      expect(readFileSync(out("chunk-new.js"), "utf8")).toBe("new chunk");
      for (const gone of ["my/page.js.gz", "chunk-old.js", "chunk-old.js.gz", "client-build.json", "client-preloads.json", "client-metafile.json"]) {
        expect(existsSync(out(gone))).toBe(false);
      }
      for (const kept of ["client-manifest.json", "manifest.json", "index.css"]) {
        expect(existsSync(out(kept))).toBe(true);
      }
    },
    "creates the output dir on a fresh checkout and honors keep options": () => {
      put("staged/a.js", "a");
      publishClientBuild(join(dir, "staged"), join(dir, "out"), { keepMetafile: true, keepPreloads: true });
      expect(readFileSync(join(dir, "out", "a.js"), "utf8")).toBe("a");

      put("out/client-preloads.json", "{}");
      put("out/client-metafile.json", "{}");
      put("staged/a.js", "a2");
      publishClientBuild(join(dir, "staged"), join(dir, "out"), { keepMetafile: true, keepPreloads: true });
      expect(existsSync(join(dir, "out", "client-preloads.json"))).toBe(true);
      expect(existsSync(join(dir, "out", "client-metafile.json"))).toBe(true);
    },
  }, async () => { await tearDown3(); await tearDown(); await setUp(); await setUp3(); }));
});
