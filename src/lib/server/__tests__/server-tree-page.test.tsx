import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import React from "react";
import {
  isClientEntryPage,
  lazyClientIndex,
  loadClientRegistry,
  readServerTreeManifest,
  renderServerTreeProps,
  resolveWebModule,
  serverTreeRoute,
  serverTreeView,
  staleBuildError,
} from "../server-tree-page";
import type { ServerTreeManifest } from "../../web/server-tree";
import Page from "./fixtures/server-tree/page";
import { inTurn } from "../../__tests__/named-cases";

/**
 * Phase 3 of server component pages: the server side. The fixture dir stands
 * in for src/web (webDir), so "src/web/Counter.tsx" is fixtures/server-tree/Counter.tsx.
 */
const WEB = join(import.meta.dir, "fixtures", "server-tree");
const resolveFile = (file: string) => resolveWebModule(WEB, file);
const COUNTER = { file: "src/web/Counter.tsx", exports: ["Badge", "Counter"] };
const STRAY = { file: "src/web/Stray.tsx", exports: ["Stray"] };
const BROKEN = { file: "src/web/Broken.tsx", exports: [] };
const MANIFEST: ServerTreeManifest = { routes: { shop: [COUNTER] }, clients: [COUNTER, STRAY] };

const tmp = mkdtempSync(join(tmpdir(), "ucc-server-tree-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("isClientEntryPage", () => {
  test("a page exporting loadData or clientEntry is a client entry, others may be server components", () => inTurn({
    "a page exporting loadData or clientEntry stays a client-entry page, async or not": () => {
      expect(isClientEntryPage({ loadData: async () => ({}) })).toBe(true);
      expect(isClientEntryPage({ clientEntry: "./App.client" })).toBe(true);
      expect(isClientEntryPage({ clientEntry: ["./A.client", "./B.client"] })).toBe(true);
    },
    "a page with neither may be a server component": () => {
      expect(isClientEntryPage({})).toBe(false);
      expect(isClientEntryPage({ loadData: "not a function" })).toBe(false);
    },
  }));
});

describe("staleBuildError", () => {
  const syncPage = () => null;
  const asyncPage = async () => null;
  const indexed = (pages: ServerTreeManifest["pages"]): ServerTreeManifest => ({ routes: {}, clients: [], pages });

  test("a page is stale when unseen or of another kind; without the index only an async one is", () => inTurn({
    "with the build's page index, a page it has not seen fails, sync or async, client entry or not": () => {
      for (const [clientEntry, page] of [[false, syncPage], [false, asyncPage], [true, syncPage]] as const) {
        expect(staleBuildError("shop", indexed({}), clientEntry, page)).toMatch(/shop is a page server-tree\.json does not know.*build:client/);
      }
    },
    "a page whose kind flipped since the build fails; a matching kind passes": () => {
      expect(staleBuildError("shop", indexed({ shop: "client-entry" }), false, syncPage)).toMatch(/shop is a server component but server-tree\.json does not list it/);
      expect(staleBuildError("shop", indexed({ shop: "server-tree" }), true, syncPage)).toMatch(/shop is a client-entry page but server-tree\.json lists it as a server component/);
      expect(staleBuildError("shop", indexed({ shop: "client-entry" }), true, syncPage)).toBeUndefined();
    },
    "a server-only page fits either way: loadData with no client boundary, or a plain server page": () => {
      expect(staleBuildError("help", indexed({ help: "server-only" }), false, syncPage)).toBeUndefined();
      expect(staleBuildError("design", indexed({ design: "server-only" }), true, syncPage)).toBeUndefined();
    },
    "without the page index, only an async non-client-entry page is known to be stale": () => {
      const bare: ServerTreeManifest = { routes: {}, clients: [] };
      expect(staleBuildError("shop", bare, false, asyncPage)).toMatch(/shop is a server component but server-tree\.json does not list it/);
      expect(staleBuildError("shop", bare, true, asyncPage)).toBeUndefined();
      expect(staleBuildError("shop", bare, false, syncPage)).toBeUndefined();
    },
  }));
});

describe("readServerTreeManifest", () => {
  test("the manifest is empty before a build, and read again after one", () => inTurn({
    "is empty when the build has not written it": () => {
      expect(readServerTreeManifest(join(tmp, "missing.json"))).toEqual({ routes: {}, clients: [] });
    },
    "reads the manifest and re-reads it after a rebuild": () => {
      const path = join(tmp, "server-tree.json");
      writeFileSync(path, JSON.stringify(MANIFEST));
      expect(readServerTreeManifest(path)).toEqual(MANIFEST);
      writeFileSync(path, JSON.stringify({ routes: {}, clients: [] }));
      utimesSync(path, new Date(), new Date(Date.now() + 5_000));
      expect(readServerTreeManifest(path).routes).toEqual({});
    },
  }));
});

describe("resolveWebModule", () => {
  test("a module id maps to its source or dist file, src/lib included", () => inTurn({
    "maps a module id to the source file, or the dist .js": () => {
      expect(resolveWebModule(WEB, "src/web/Counter.tsx")).toBe(join(WEB, "Counter.tsx"));
      const dist = mkdtempSync(join(tmp, "dist-"));
      writeFileSync(join(dist, "Counter.js"), "export {};\n");
      expect(resolveWebModule(dist, "src/web/Counter.tsx")).toBe(join(dist, "Counter.js"));
      expect(() => resolveWebModule(WEB, "src/web/Nope.tsx")).toThrow(/client module src\/web\/Nope\.tsx not found/);
    },
    "a src/lib module id resolves under the web dir's sibling lib dir (source and dist)": () => {
      const root = mkdtempSync(join(tmp, "root-"));
      mkdirSync(join(root, "web"));
      mkdirSync(join(root, "lib", "web"), { recursive: true });
      writeFileSync(join(root, "lib", "web", "Column.tsx"), "export {};\n");
      expect(resolveWebModule(join(root, "web"), "src/lib/web/Column.tsx")).toBe(join(root, "lib", "web", "Column.tsx"));
      writeFileSync(join(root, "lib", "web", "Rail.js"), "export {};\n");
      expect(resolveWebModule(join(root, "web"), "src/lib/web/Rail.tsx")).toBe(join(root, "lib", "web", "Rail.js"));
      // The real tree: the runner's web dir finds a real src/lib client module.
      const realWeb = join(import.meta.dir, "..", "..", "..", "web");
      expect(resolveWebModule(realWeb, "src/lib/web/nav-links.tsx")).toBe(join(realWeb, "..", "lib", "web", "nav-links.tsx"));
    },
  }));
});

describe("loadClientRegistry", () => {
  test("a route registry imports each listed export and fails on a missing one", () => inTurn({
    "imports each listed export, memo-wrapped ones included": async () => {
      const registry = await loadClientRegistry([COUNTER], resolveFile);
      expect(Object.keys(registry).sort()).toEqual(["src/web/Counter.tsx#Badge", "src/web/Counter.tsx#Counter"]);
    },
    "fails on an export the module does not have (stale build)": async () => {
      await expect(loadClientRegistry([{ file: COUNTER.file, exports: ["Gone"] }], resolveFile)).rejects.toThrow(
        /src\/web\/Counter\.tsx has no export "Gone"/,
      );
    },
  }));

  test("the app-wide index skips what cannot load", () => inTurn({
    "a module that cannot load fails a route registry, but is skipped in the app-wide index": async () => {
      await expect(loadClientRegistry([BROKEN], resolveFile)).rejects.toThrow(/browser only/);
      const registry = await loadClientRegistry([BROKEN, STRAY], resolveFile, { skipUnloadable: true });
      expect(Object.keys(registry)).toEqual(["src/web/Stray.tsx#Stray"]);
    },
    "a listed export the module lacks is skipped in the app-wide index, not fatal": async () => {
      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
      try {
        const registry = await loadClientRegistry([{ file: COUNTER.file, exports: ["Gone", "Counter"] }], resolveFile, {
          skipUnloadable: true,
        });
        expect(Object.keys(registry)).toEqual(["src/web/Counter.tsx#Counter"]);
      } finally {
        console.warn = warn;
      }
      expect(warnings.some((w) => w.includes('src/web/Counter.tsx export "Gone"'))).toBe(true);
    },
  }));
});

describe("serverTreeRoute + renderServerTreeProps", () => {
  test("is undefined for a route that is not a server-tree route", () => {
    expect(serverTreeRoute("other", MANIFEST, resolveFile)).toBeUndefined();
  });

  test("the server's HTML and the browser's decode of the payload are the same", () => inTurn({
    "runs the async server page with params and searchParams, and the view renders the payload": async () => {
      const route = (await serverTreeRoute("shop", MANIFEST, resolveFile))!;
      const props = await renderServerTreeProps(Page, { params: { name: "cart" }, searchParams: { start: "4" } }, route);
      // What the browser receives is plain JSON: the server page is not in it.
      const wire = JSON.parse(JSON.stringify(props));
      expect(wire).toEqual(props);
      expect(JSON.stringify(wire)).not.toContain("Heading");
      const html = renderToString(React.createElement(route.View, props));
      expect(html).toBe('<h1>shop cart</h1><section data-count="4"><b>new</b><span>from the server</span></section>');
    },
    "the browser's decode of the wire payload renders the same HTML as the server's": async () => {
      const route = (await serverTreeRoute("shop", MANIFEST, resolveFile))!;
      const props = await renderServerTreeProps(Page, { params: { name: "x" }, searchParams: {} }, route);
      // The browser root builds its own registry from the same modules.
      const browserRegistry = await loadClientRegistry([COUNTER], resolveFile);
      const browser = renderToString(React.createElement(serverTreeView(browserRegistry), JSON.parse(JSON.stringify(props))));
      expect(browser).toBe(renderToString(React.createElement(route.View, props)));
    },
  }));

  test("a client component that is missing, or cannot load, makes the route fail", () => inTurn({
    "a client component outside the route's registry fails with its module": async () => {
      const route = (await serverTreeRoute("shop", MANIFEST, resolveFile))!;
      const { Stray } = await import("./fixtures/server-tree/Stray");
      const StrayPage = () => React.createElement("main", null, React.createElement(Stray));
      await expect(renderServerTreeProps(StrayPage, { params: {}, searchParams: {} }, route)).rejects.toThrow(
        /client component Stray \(src\/web\/Stray\.tsx#Stray\) is not in this route's registry/,
      );
    },
    "a route-listed module that cannot load on the server makes the route throw": async () => {
      const manifest: ServerTreeManifest = {
        routes: { strict: [COUNTER, { ...BROKEN, exports: ["Anything"] }] },
        clients: [COUNTER, BROKEN, STRAY],
      };
      await expect(serverTreeRoute("strict", manifest, resolveFile)!).rejects.toThrow(/browser only/);
    },
  }));

  test("the app-wide index never imports a module the payload does not reach", async () => {
    // Broken.tsx throws on import: touching it would log a skip warning.
    const manifest: ServerTreeManifest = { routes: { lazy: [COUNTER] }, clients: [COUNTER, BROKEN, STRAY] };
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      const route = (await serverTreeRoute("lazy", manifest, resolveFile))!;
      const props = await renderServerTreeProps(Page, { params: { name: "x" }, searchParams: {} }, route);
      expect(JSON.stringify(props)).toContain("src/web/Counter.tsx#Counter");
    } finally {
      console.warn = warn;
    }
    expect(warnings.filter((w) => w.includes("Broken"))).toEqual([]);
    expect(resolveFile(BROKEN.file) in require.cache || realpathSync(resolveFile(BROKEN.file)) in require.cache).toBe(false);
  });

  test("a rebuild replaces the route's cache entry: one entry per route, the newer manifest wins", async () => {
    let resolves = 0;
    const counting = (file: string) => {
      resolves += 1;
      return resolveFile(file);
    };
    const clients = [COUNTER, STRAY];
    const first: ServerTreeManifest = { routes: { rebuilt: [COUNTER] }, clients };
    const second: ServerTreeManifest = { routes: { rebuilt: [STRAY] }, clients };
    const a = await serverTreeRoute("rebuilt", first, counting)!;
    expect(Object.keys(a.registry).sort()).toEqual(["src/web/Counter.tsx#Badge", "src/web/Counter.tsx#Counter"]);
    // Same content: served from the cache, nothing loaded again.
    let before = resolves;
    expect(await serverTreeRoute("rebuilt", first, counting)!).toBe(a);
    expect(resolves).toBe(before);
    // Rebuild: the newer content wins.
    const b = await serverTreeRoute("rebuilt", second, counting)!;
    expect(Object.keys(b.registry)).toEqual(["src/web/Stray.tsx#Stray"]);
    // Back to the first content: its old entry was replaced, not kept beside
    // the new one, so the route loads again instead of hitting a stale entry.
    before = resolves;
    const c = await serverTreeRoute("rebuilt", first, counting)!;
    expect(c).not.toBe(a);
    expect(resolves).toBeGreaterThan(before);
    expect(Object.keys(c.registry).sort()).toEqual(Object.keys(a.registry).sort());
  });

  test("a failed load is not cached: the next request retries", async () => {
    let resolves = 0;
    const counting = (file: string) => {
      resolves += 1;
      return resolveFile(file);
    };
    const manifest: ServerTreeManifest = { routes: { broken: [{ ...BROKEN, exports: ["X"] }] }, clients: [] };
    await expect(serverTreeRoute("broken", manifest, counting)!).rejects.toThrow(/browser only/);
    const afterFirst = resolves;
    await Promise.resolve();
    await expect(serverTreeRoute("broken", manifest, counting)!).rejects.toThrow(/browser only/);
    // The second request loaded the module again instead of replaying the failure.
    expect(resolves).toBeGreaterThan(afterFirst);
  });
});

describe("a client module evaluated again (bun --hot, or a test file run twice)", () => {
  // Deleting the require.cache entry makes the next import evaluate the file
  // again: a new namespace and new component functions, as after a hot edit.
  const reevaluate = async (path: string) => {
    delete require.cache[path];
    delete require.cache[realpathSync(path)];
    return await import(path);
  };
  const tempWeb = (name: string) => {
    const web = mkdtempSync(join(tmp, "reeval-web-"));
    writeFileSync(join(web, `${name}.tsx`), `"use client";\nexport function ${name}() { return null; }\n`);
    return { web, path: join(web, `${name}.tsx`), resolve: (file: string) => resolveWebModule(web, file) };
  };

  test("after a module is evaluated again, both registries know the new instance", () => inTurn({
    "the route's registry is rebuilt with the new instance, so the page's component still matches": async () => {
      const { path, resolve } = tempWeb("Hot");
      const HOT = { file: "src/web/Hot.tsx", exports: ["Hot"] };
      const manifest: ServerTreeManifest = { routes: { hot: [HOT] }, clients: [HOT] };
      const before = (await serverTreeRoute("hot", manifest, resolve))!;
      const { Hot } = await reevaluate(path);
      const after = (await serverTreeRoute("hot", manifest, resolve))!;
      expect(after).not.toBe(before);
      expect(after.registry["src/web/Hot.tsx#Hot"]).toBe(Hot);
      // Rendered as a client reference, never called as a server component.
      const HotPage = () => React.createElement("main", null, React.createElement(Hot));
      const props = await renderServerTreeProps(HotPage, { params: {}, searchParams: {} }, after);
      expect(JSON.stringify(props)).toContain("src/web/Hot.tsx#Hot");
      // Unchanged modules: served from the cache again.
      expect(await serverTreeRoute("hot", manifest, resolve)!).toBe(after);
    },
    "the app-wide index knows the new instance of a module it already indexed": async () => {
      const { path, resolve } = tempWeb("Warm");
      const index = lazyClientIndex([{ file: "src/web/Warm.tsx", exports: ["Warm"] }], resolve);
      const first = await import(path);
      expect(await index(first.Warm)).toBe("src/web/Warm.tsx#Warm");
      const second = await reevaluate(path);
      expect(second.Warm).not.toBe(first.Warm);
      expect(await index(second.Warm)).toBe("src/web/Warm.tsx#Warm");
      expect(await index(() => null)).toBeUndefined();
    },
  }));
});

describe("lazyClientIndex", () => {
  test("imports a client module only once the server has evaluated it", async () => {
    const web = mkdtempSync(join(tmp, "lazy-web-"));
    writeFileSync(join(web, "Late.tsx"), '"use client";\nexport function Late() { return null; }\n');
    const resolveLate = (file: string) => resolveWebModule(web, file);
    const latePath = join(web, "Late.tsx");
    const inCache = () => latePath in require.cache || realpathSync(latePath) in require.cache;
    const index = lazyClientIndex([{ file: "src/web/Late.tsx", exports: ["Late"] }], resolveLate);
    expect(await index(() => null)).toBeUndefined();
    expect(inCache()).toBe(false);
    const { Late } = await import(latePath);
    expect(await index(Late)).toBe("src/web/Late.tsx#Late");
  });
});
