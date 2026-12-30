import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import { createApp } from "../../../../runner/server";
import { issueSession, SESSION_COOKIE } from "../../../../lib/web/auth";
import AppShell from "../../../../lib/web/app-shell";
import { decodePayload, type ServerTreeManifest, type TreeNode } from "../../../../lib/web/server-tree";
import { loadClientRegistry, resolveWebModule } from "../../../../lib/server/server-tree-page";
import MyLayout from "../../layout";
import AddonLayout from "../layout";
import { named } from "../../../../lib/__tests__/named-cases";

/**
 * /my/addon end to end through the real router. page.tsx is a server
 * component (a server-tree route): it runs on the server, the HTML is rendered
 * from its payload, and the payload travels to the browser as the page's props
 * ({ __tree }) - in the boot props on a full load, in the JSON body on client
 * navigation - where the generated __ClientRoot.js decodes it.
 *
 * Needs a current client build (public/dist), like every route test.
 */
const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const get = (path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie, ...headers } }));
const getHtml = async (path: string) => await (await get(path)).text();

const DIST = join(import.meta.dir, "../../../../../public/dist");
const WEB = join(import.meta.dir, "../../..");
const treeManifest = (): ServerTreeManifest => JSON.parse(readFileSync(join(DIST, "server-tree.json"), "utf8"));
const bootProps = (html: string) =>
  JSON.parse(/id="__CLIENT_PROPS__"[^>]*>([\s\S]*?)<\/script>/.exec(html)![1]!) as { __tree: TreeNode };
/** #root's page part: between AjaxPage's Suspense markers. */
const pagePart = (html: string) => /<!--\$-->([\s\S]*?)<!--\/\$-->/.exec(html)![1]!;
/** The route's registry, from the real modules the build listed. */
const registry = async () =>
  loadClientRegistry(treeManifest().routes["my/addon"]!, (file) => resolveWebModule(WEB, file));
/** The decoded payload inside the route's layouts: what the server renders and the browser hydrates. */
const composed = async (tree: TreeNode) =>
  React.createElement(MyLayout, null, React.createElement(AddonLayout, null, decodePayload(tree, await registry())));

describe("/my/addon route", () => {
  it("renders one document: the three column shell inside both layouts, the nav rail beside it", async () => {
    await named("renders the three column shell with the route as page title", async () => {
      const html = await getHtml("/my/addon");
      expect(html).toContain("<title>my/addon</title>");
      expect(html).toContain('data-column="main"');
      expect(html).toContain('data-column="aside"');
      expect(html).toContain("data-addon-shell");
      // Phase 21: the left column is the page's own SideBarColumn ("Left"),
      // with its own handle; addon's layout no longer has a nav handle.
      expect(html).not.toContain('data-resize="nav"');
      expect(html).toContain('data-sidebar="page"');
      expect(html).toContain("data-sidebar-resize");
      expect(html).toContain('data-resize="aside"');
    });
    await named("B1: renders the server page's tree inside AppShell and both layouts, in order", async () => {
      const html = await getHtml("/my/addon");
      // #root opens with AjaxPage's Suspense marker: the layouts sit inside AppShell.
      expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
      const my = html.indexOf('data-layout="my"');
      const shell = html.indexOf("data-addon-shell");
      const main = html.indexOf('data-column="main"');
      expect(my).toBeGreaterThan(html.indexOf('id="root"'));
      expect(shell).toBeGreaterThan(my);
      expect(main).toBeGreaterThan(shell);
      // The titles the server page computed.
      expect(html).toMatch(/data-column="main"[\s\S]*>Main<\/span>/);
      expect(html).toMatch(/data-aside-header[\s\S]*>Right<\/div>/);
    });
    await named("renders the nav rail in the shell, beside the page", async () => {
      const html = await getHtml("/my/addon");
      const mainAt = html.indexOf('data-column="main"');
      expect(mainAt).toBeGreaterThan(-1);
      // AppShell renders the rail; the route layouts sit inside it.
      expect(html.indexOf('<nav aria-label="Main"')).toBeGreaterThan(mainAt);
      expect(html).not.toContain('id="side-nav"');
      // The document shell stays outermost and single.
      expect(html.match(/<!DOCTYPE html>/g)).toHaveLength(1);
      expect(html.match(/<html/g)).toHaveLength(1);
    });
  });

  it("B2, C1, C2: boots __ClientRoot.js with exactly { __tree }, which names registered client components only", async () => {
    await named("B2: loads the generated __ClientRoot.js, not the page", async () => {
      const html = await getHtml("/my/addon");
      expect(html).toMatch(/<script type="module" src="\/dist\/my\/addon\/__ClientRoot\.js\?v=/);
      expect(html).not.toContain("/dist/my/addon/page.js");
    });
    await named("C1: boots the browser with exactly { __tree }, never the old loadData props", async () => {
      const props = bootProps(await getHtml("/my/addon"));
      expect(Object.keys(props)).toEqual(["__tree"]);
      expect(props).not.toHaveProperty("mainTitle");
      expect(props).not.toHaveProperty("asideTitle");
    });
    await named("C2: the payload references only registered client components and carries no server code", async () => {
      const props = bootProps(await getHtml("/my/addon"));
      const json = JSON.stringify(props.__tree);
      const ids = [...new Set([...json.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]!))].sort();
      expect(ids).toEqual(["src/web/my/ReturnLabel.tsx#ReturnLabel", "src/web/my/addon/MainColumn.tsx#MainColumn", "src/web/my/addon/RightColumn.tsx#RightColumn", "src/web/my/addon/SideBarColumn.tsx#SideBarColumn"]);
      const listed = treeManifest().routes["my/addon"]!.flatMap((m) => m.exports.map((e) => `${m.file}#${e}`));
      for (const id of ids) expect(listed).toContain(id);
      expect(json).not.toContain("AddonPage");
      expect(json).not.toContain("addonTitles");
    });
  });

  it("C3: decoding the boot props inside the layouts renders exactly the server's page HTML", async () => {
    const html = await getHtml("/my/addon");
    const rendered = renderToString(await composed(bootProps(html).__tree));
    expect(rendered).toBe(pagePart(html));
  });

  it("E1, E2: client navigation gets the same payload, entry and page markup", async () => {
    await named("E1: client navigation gets the same payload as JSON, pointing at the same entry", async () => {
      const html = await getHtml("/my/addon");
      const res = await get("/my/addon", { Accept: "application/json" });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { themePath: string; entry: string; props: { __tree: TreeNode }; title: string };
      expect(json.themePath).toBe("my/addon");
      expect(json.entry).toMatch(/^\/dist\/my\/addon\/__ClientRoot\.js\?v=/);
      expect(json.title).toBe("my/addon");
      expect(json.props).toEqual(bootProps(html));
    });
    await named("E2: AppShell given the navigation JSON renders the same page markup as the full load", async () => {
      const html = await getHtml("/my/addon");
      const json = (await (await get("/my/addon", { Accept: "application/json" })).json()) as { props: { __tree: TreeNode } };
      const reg = await registry();
      // What the route entry's default export is: the layouts around the decoded tree.
      const Entry = (props: { __tree: TreeNode }) =>
        React.createElement(MyLayout, null, React.createElement(AddonLayout, null, decodePayload(props.__tree, reg)));
      const shell = renderToString(
        React.createElement(AppShell, { themePath: "my/addon", Component: Entry, props: json.props, location: "/my/addon" }),
      );
      expect(pagePart(shell)).toBe(pagePart(html));
    });
  });
});

describe("/my/addon with a stale client build", () => {
  const dist = mkdtempSync(join(tmpdir(), "ucc-stale-dist-"));
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  it("fails loudly when server-tree.json and the page disagree, never serving the page unhydrated", async () => {
    await named("fails loudly when server-tree.json does not list the route, never rendering the server page as a client page", async () => {
      const manifestPath = join(dist, "server-tree.json");
      writeFileSync(manifestPath, JSON.stringify({ routes: {}, clients: [] }));
      const stale = createApp({ serverTreeManifestPath: manifestPath });
      const errors: unknown[] = [];
      const consoleError = console.error;
      console.error = (...args: unknown[]) => void errors.push(...args);
      let res: Response;
      try {
        res = await stale.fetch(new Request("http://localhost/my/addon", { headers: { Cookie: authCookie } }));
      } finally {
        console.error = consoleError;
      }
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("data-column");
      expect(errors.map(String).join("\n")).toMatch(/my\/addon is a server component but server-tree\.json does not list it.*rebuild the client/);
    });
    await named("fails loudly for a sync server page the build has not seen, never serving it unhydrated", async () => {
      const manifestPath = join(dist, "server-tree-unseen.json");
      const { routes, pages, ...rest } = treeManifest();
      const { "my/notifications": _route, ...otherRoutes } = routes;
      const { "my/notifications": _kind, ...otherPages } = pages!;
      writeFileSync(manifestPath, JSON.stringify({ ...rest, routes: otherRoutes, pages: otherPages }));
      const { res, errors } = await fetchQuietly(createApp({ serverTreeManifestPath: manifestPath }), "/my/notifications");
      expect(res.status).toBe(500);
      expect(errors).toMatch(/my\/notifications is a page server-tree\.json does not know.*rebuild the client/);
    });
    await named("fails loudly when a page went back to the client-entry API after the build listed it as a server component", async () => {
      const manifestPath = join(dist, "server-tree-flipped.json");
      const manifest = treeManifest();
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, pages: { ...manifest.pages, "my/sessions": "server-tree" } }));
      const { res, errors } = await fetchQuietly(createApp({ serverTreeManifestPath: manifestPath }), "/my/sessions");
      expect(res.status).toBe(500);
      expect(errors).toMatch(/my\/sessions is a client-entry page but server-tree\.json lists it as a server component/);
    });
  });

  const fetchQuietly = async (target: ReturnType<typeof createApp>, path: string) => {
    const errors: unknown[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => void errors.push(...args);
    try {
      const res = await target.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie } }));
      return { res, errors: errors.map(String).join("\n") };
    } finally {
      console.error = consoleError;
    }
  };

  it("ignores a stale server-tree.json entry for a route that is not a server-tree route", async () => {
    const manifestPath = join(dist, "server-tree-stale-entry.json");
    writeFileSync(manifestPath, JSON.stringify({ ...treeManifest(), routes: { ...treeManifest().routes, "my/sessions": [] } }));
    const stale = createApp({ serverTreeManifestPath: manifestPath });
    const fetchSessions = (target: typeof app) =>
      target.fetch(new Request("http://localhost/my/sessions", { headers: { Cookie: authCookie, Accept: "application/json" } }));
    const [res, fresh] = await Promise.all([fetchSessions(stale), fetchSessions(app)]);
    expect(res.status).toBe(fresh.status);
    expect(Object.keys(await res.json())).not.toContain("__tree");
  });
});

describe("/my/addon's own left column (Phase 21 T5)", () => {
  it("one page column, first in the shell, beside the hidden default one", async () => {
    await named("app.fetch /my/addon → 200 with one #sidebar-toggle and the page column (the T5 mid-edit 500 is gone)", async () => {
      // The 500 seen live during T5: page.tsx imported the src/lib SideBarColumn
      // directly while the client build found "use client" boundaries under
      // src/web only, so the server ran it as a server component (Invalid hook
      // call). The build now walks into src/lib (H1), and since M1 SideBarColumn
      // lives beside RightColumn in src/web/my/addon, listed in server-tree.json.
      const res = await get("/my/addon");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.match(/id="sidebar-toggle"/g)).toHaveLength(1);
      expect(html).toContain('data-sidebar="page"');
      expect(html).not.toContain("Invalid hook call");
      const files = treeManifest().routes["my/addon"]!.map((m) => m.file);
      expect(files).toContain("src/web/my/addon/SideBarColumn.tsx");
    });
    await named("renders <SideBarColumn title=\"Left\"> first in the shell: Left, Main, Right", async () => {
      const html = await getHtml("/my/addon");
      const page = html.indexOf('data-sidebar="page"');
      expect(page).toBeGreaterThan(-1);
      expect(html.slice(page, html.indexOf(">", page))).toContain('aria-label="Left"');
      expect(html).toMatch(/data-sidebar-title=""[^>]*>Left</);
      expect(page).toBeLessThan(html.indexOf('data-column="main"'));
      expect(html.indexOf('data-column="main"')).toBeLessThan(html.indexOf('data-column="aside"'));
    });
    await named("the default column is still in the DOM (CSS hides it); the page column holds no nav links", async () => {
      const html = await getHtml("/my/addon");
      expect(html.match(/data-sidebar="default"/g)).toHaveLength(1);
      expect(html.match(/data-sidebar="page"/g)).toHaveLength(1);
      expect(html.match(/<nav aria-label="Main"/g)).toHaveLength(1);
      const pageCol = html.slice(html.indexOf('data-sidebar="page"'), html.indexOf('data-column="main"'));
      expect(pageCol).not.toContain('aria-label="Main"');
      expect(html.match(/id="sidebar-toggle"/g)).toHaveLength(1);
      expect(html).not.toContain("--addon-nav-w");
    });
  });
});

describe("/my/see-desktop keeps AppShell's default left column (Phase 21 T5)", () => {
  // Deterministic, from the build's registry and the page source (its
  // app.fetch SSR is src/runner/__tests__/see-desktop-ssr.test.ts), and
  // AppShell's own SSR tests already pin the default column on every client page.
  it("renders no page column of its own, so the default (NavLinks) column shows there", () => {
    const files = treeManifest().routes["my/see-desktop"]!.map((m) => m.file);
    expect(files).not.toContain("src/web/my/addon/SideBarColumn.tsx");
    expect(files).toContain("src/web/my/addon/RightColumn.tsx");
    const page = readFileSync(new URL("../../see-desktop/page.tsx", import.meta.url), "utf8");
    expect(page).not.toMatch(/LeftColumn|SideBarColumn/);
  });
});
