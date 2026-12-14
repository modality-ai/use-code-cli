import { readFileSync } from "node:fs";
import React from "react";
import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createApp } from "../server";
import * as sessions from "../../lib/sessions";
import * as scripts from "../../scripts/index";
import { clearSessionsCache } from "../../lib/live";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";
import { renderDocument } from "../../web/layout";

const LIVE_SESSION = { name: "live-session", pid: 4242, online: true, sessionId: "live-sid", status: "busy", hero: "Tester", cwd: "/tmp/live-project", updatedAt: Date.now() } as any;
const readSessionsSpy = spyOn(sessions, "readSessions").mockResolvedValue([
  { name: "use-code-cli-51", pid: 12345, online: true, sessionId: "sid", status: "active", updatedAt: Date.now() } as any,
  LIVE_SESSION,
]);
const executeSpy = spyOn(scripts.aiTool, "execute").mockImplementation(async (props: any) => {
  if (props?.command === "projects") return { success: true, data: [{ dir: "demo", cwd: "/tmp/demo", sessions: 1, active: 1 }] } as any;
  // The listings: one distinct live session, so a page can be checked for it.
  if (props?.command === "sessions") return { success: true, data: [LIVE_SESSION] } as any;
  if (props?.command === "session") return { success: true, data: { name: LIVE_SESSION.name, transcriptPath: null, online: true, status: "busy", hero: "Tester", sessionId: LIVE_SESSION.sessionId, cwd: LIVE_SESSION.cwd } } as any;
  return { success: true, data: { name: "use-code-cli-51", transcriptPath: null, online: true, status: "active" } } as any;
});

// /claude-login's loadData runs `claude auth status` (~90 ms per request, and it
// would read real account state). Serve a fixed fixture for that command only.
const CLAUDE_AUTH_STATUS_FIXTURE = JSON.stringify({ loggedIn: false });
const realSpawn = Bun.spawn;
const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: unknown, opts?: unknown) => {
  if (Array.isArray(cmd) && cmd[0] === "claude") {
    return { stdout: new Response(CLAUDE_AUTH_STATUS_FIXTURE).body, exited: Promise.resolve(0) };
  }
  return (realSpawn as (...args: unknown[]) => unknown)(cmd, opts);
}) as typeof Bun.spawn);

// Module-level spies leak into every later test file in the same worker unless restored.
afterAll(() => {
  readSessionsSpy.mockRestore();
  executeSpy.mockRestore();
  spawnSpy.mockRestore();
});

const app = createApp();
const authToken = await issueSession("owner");
const authCookie = `${SESSION_COOKIE}=${authToken}`;
const getHtml = async (path: string) => await (await app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie } }))).text();
const bootPropsOf = (html: string): Record<string, any> => {
  const match = /<script id="__CLIENT_PROPS__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  expect(match).not.toBeNull();
  expect(html.indexOf("__CLIENT_PROPS__")).toBeLessThan(html.indexOf('<div id="root"'));
  return JSON.parse(match![1]!);
};

/** A block of the serialized layout by id (walks the whole tree). */
const layoutBlock = (node: any, id: string): any => {
  if (node?.type === "block") return node.id === id ? node : undefined;
  for (const child of node?.children ?? []) {
    const found = layoutBlock(child, id);
    if (found) return found;
  }
  return undefined;
};

describe("web page SSR + client bundle injection", () => {
  it("renders the RootLayout shell without React 18 UMD globals", async () => {
    const html = await getHtml("/help");
    expect(html).toContain('<div id="root"');
    expect(html).toContain('<link rel="stylesheet" href="/dist/style.');
    expect(html).not.toContain("unpkg.com/react@18");
    expect(html).not.toContain("unpkg.com/react-dom@18");
  });

  it("does not inject a client bundle or boot props for pages without client code", async () => {
    for (const path of ["/help", "/design"]) {
      const html = await getHtml(path);
      expect(html).not.toContain('<script type="module"');
      expect(html).not.toContain("__CLIENT_PROPS__");
      expect(html).not.toContain("__REACT_DATA__");
    }
  });

  it("emits an escaped JSON props script in head, outside #root, only when bootProps are given", async () => {
    const withProps = await renderDocument({
      title: "test",
      children: null,
      bootProps: { html: "<b>&" },
    });
    expect(withProps).toContain('<script id="__CLIENT_PROPS__" type="application/json">{"html":"\\u003cb>&"}</script>');
    expect(withProps.indexOf("__CLIENT_PROPS__")).toBeLessThan(withProps.indexOf('<div id="root"'));
    expect(withProps.indexOf("__CLIENT_PROPS__")).toBeLessThan(withProps.indexOf("</head>"));

    expect(await renderDocument({ title: "test", children: null })).not.toContain("__CLIENT_PROPS__");
  });

  it("states the layout screen's box once, in the shell, so the composer ends inside the viewport", async () => {
    // The screen's height is the viewport minus what sits above it (#root's top
    // padding, the small-screen nav margin), and the root drops its bottom
    // padding/margin while a screen is mounted. Restating these numbers in
    // LayoutScreen is what put the composer 40px below a 390px-wide viewport.
    const html = await renderDocument({ title: "test", children: null });
    expect(html).toContain("--screen-height: calc(100dvh - var(--layout-top))");
    expect(html).toContain("--layout-top: calc(1rem + 3rem)");
    expect(html).toContain("#root:has([data-layout-screen]) { padding-bottom: 0; margin-bottom: 0; }");
  });

  it("resolves lazy Suspense boundaries during SSR instead of deferring them to the client", async () => {
    const Lazy = React.lazy(async () => ({ default: () => React.createElement("span", null, "lazy body") }));
    const children = React.createElement(
      React.Suspense,
      { fallback: React.createElement("p", null, "loading") },
      React.createElement(Lazy),
    );
    const html = await renderDocument({ title: "test", children });
    expect(html).toContain("lazy body");
    expect(html).not.toContain("<!--$!-->");
    expect(html).toContain("<!--$?-->");
    expect(html.match(/<!DOCTYPE html>/g)).toHaveLength(1);
  });

  it("emits loadData as parseable boot props outside #root on a client route", async () => {
    const html = await getHtml("/my/project/foo");
    const match = /<script id="__CLIENT_PROPS__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    expect(html.indexOf("__CLIENT_PROPS__")).toBeLessThan(html.indexOf('<div id="root"'));
    expect(JSON.parse(match![1]!)).toEqual({ name: "foo" });
  });

  // Entry scripts carry a content-hash query (versionManifest in tools/build-client.ts).
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryScript = (url: string) => new RegExp(`<script type="module" src="${escapeRe(url)}\\?v=[0-9a-z]+">`);

  it("injects exactly one manifest script on every client route", async () => {
    const clientRoutes: Array<[string, string]> = [
      ["/claude-login", "/dist/claude-login/ClaudeLoginApp.client.js"],
      ["/my/notifications", "/dist/my/notifications/NotificationsApp.client.js"],
      ["/my/project/foo", "/dist/my/project/[name]/ProjectExec.client.js"],
      ["/my/project/foo/config", "/dist/my/project/[name]/config/ProjectConfig.client.js"],
      ["/my/projects", "/dist/my/projects/ProjectsApp.client.js"],
      ["/my/schedule", "/dist/my/schedule/ScheduleApp.client.js"],
      ["/my/schedule/add", "/dist/my/schedule/add/ScheduleAddPage.client.js"],
      ["/my/trash", "/dist/my/trash/TrashPage.client.js"],
      ["/my/session/foo", "/dist/my/session/[name]/SessionView.client.js"],
      ["/my/sessions", "/dist/my/sessions/SessionsApp.client.js"],
      ["/my/tunnel", "/dist/my/tunnel/TunnelApp.client.js"],
      ["/my/uploads", "/dist/my/uploads/UploadsApp.client.js"],
      ["/passkey", "/dist/passkey/PasskeyApp.client.js"],
    ];
    for (const [path, url] of clientRoutes) {
      const html = await getHtml(path);
      expect(html.match(/<script type="module"/g)?.length ?? 0).toBe(1);
      expect(html).toMatch(entryScript(url));
      expect(html).not.toContain("__REACT_DATA__");
      const scriptAt = html.search(entryScript(url));
      expect(scriptAt).toBeGreaterThan(-1);
      for (const preload of html.match(/<link rel="modulepreload" href="([^"]+)"/g) ?? []) {
        expect(html.indexOf(preload)).toBeLessThan(scriptAt);
      }
    }
  });

  it("has no clientScript escape hatch in the server", () => {
    const source = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bmod\.clientScript\b/);
    expect(source).not.toMatch(/\bif \(clientScript\)/);
    expect(source).toContain("clientAssetsFor(relDir)");
  });

  it("injects the co-located client component bundle for tunnel", async () => {
    const html = await getHtml("/my/tunnel");
    expect(html).toMatch(entryScript("/dist/my/tunnel/TunnelApp.client.js"));
  });

  it("injects the co-located client component bundle for claude-login", async () => {
    const html = await getHtml("/claude-login");
    expect(html).toMatch(entryScript("/dist/claude-login/ClaudeLoginApp.client.js"));
  });

  it("injects the co-located client component bundle for sessions", async () => {
    const html = await getHtml("/my/sessions");
    expect(html).toMatch(entryScript("/dist/my/sessions/SessionsApp.client.js"));
  });

  it("injects the co-located client component bundle for schedule", async () => {
    const html = await getHtml("/my/schedule");
    expect(html).toMatch(entryScript("/dist/my/schedule/ScheduleApp.client.js"));
    expect(bootPropsOf(html)).toHaveProperty("initial");
  });

  it("renders the standalone schedule add page with its own client bundle", async () => {
    const html = await getHtml("/my/schedule/add?project=foo");
    expect(html).toMatch(entryScript("/dist/my/schedule/add/ScheduleAddPage.client.js"));
    expect(html).toContain("Add schedule item");
    expect(html).toMatch(/Project: (?:<!-- -->)?foo/);
  });

  it("server-renders initial client component markup + hydration payload for sessions", async () => {
    const html = await getHtml("/my/sessions");
    expect(Array.isArray(bootPropsOf(html).initial)).toBe(true);
    expect(html).not.toContain("<div><script>window.__SESSIONS__");
    expect(html).toMatch(/active sessions\.|\/session\//);
  });

  it("client entries contain no manual hydration calls (build shim handles it)", () => {
    const glob = new Bun.Glob("src/web/**/*.client.tsx");
    for (const file of glob.scanSync(".")) {
      const src = require("node:fs").readFileSync(file, "utf8");
      expect(src).not.toMatch(/hydrateClient\s*\(/);
      expect(src).not.toMatch(/hydrateRoot\s*\(/);
    }
  });

  it("emits the consolidated sessionView slice on the session route", async () => {
    const html = await getHtml("/my/session/use-code-cli-51");
    // The default render is the layout, which needs no session snapshot.
    expect(bootPropsOf(html).name).toBe("use-code-cli-51");
    expect(bootPropsOf(html).layout).toBeTruthy();
    expect(html).not.toContain("<div><script>window.__SESSION_VIEW__");

    // ?legacy=1 keeps the old tree, which does boot from the snapshot.
    const legacy = await getHtml("/my/session/use-code-cli-51?legacy=1");
    expect(bootPropsOf(legacy).initial).toHaveProperty("data");
  });

  it("feeds the layout the real session list, not the default layout's demo data", async () => {
    // The listings are cached for 1s across callers: another test file in this
    // worker may have left one, so start from a clean cache.
    clearSessionsCache();
    const html = await getHtml("/my/sessions");
    // The layout's sessions-list block is serialized with the live list.
    const sessionsList = layoutBlock(bootPropsOf(html).layout.root, "sessions-list");
    expect(sessionsList.content.props.sessions[0].name).toBe("live-session");
    expect(JSON.stringify(sessionsList.content.props)).not.toContain("other-session");
    // ?layout=default is the static preview: no real data, the mods' own defaults.
    const preview = bootPropsOf(await getHtml("/my/sessions?layout=default"));
    expect(preview.layoutPreview).toBe(true);
    expect(preview.layout).toBeUndefined();
    // The whole page (not just the list block) has no demo session names left.
    expect(html).not.toContain("other-session");
    // ?legacy=1 still renders the same live list through the old tree.
    const legacy = await getHtml("/my/sessions?legacy=1");
    expect(bootPropsOf(legacy).initial[0].name).toBe("live-session");
    expect(JSON.stringify(bootPropsOf(legacy).initial)).not.toContain("other-session");
  });

  it("reads the session listing once per request", async () => {
    // Both the sessions-list props and (on a session page) the peers come from
    // ONE listing: counting the aiTool calls proves there is no second fetch.
    const count = async (path: string) => {
      clearSessionsCache();
      executeSpy.mockClear();
      await getHtml(path);
      return executeSpy.mock.calls.filter(([props]) => (props as any)?.command === "sessions").length;
    };
    expect(await count("/my/sessions")).toBe(1);
    expect(await count("/my/session/live-session")).toBe(1);
  });

  it("feeds the session layout the requested session's name and hero, not \"Peter\"", async () => {
    const html = await getHtml("/my/session/live-session");
    const layout = bootPropsOf(html).layout.root;
    expect(layoutBlock(layout, "session-header").content.props).toMatchObject({ hero: "Tester", cwd: "/tmp/live-project" });
    expect(layoutBlock(layout, "session-avatar").content.props.hero).toBe("Tester");
    expect(layoutBlock(layout, "statusbar").content.props.state).toContain("busy");
    // The default layout's demo values are gone from the serialized page.
    expect(JSON.stringify(layout)).not.toContain("The pinned message that scrolled past");
    // The preview renders no real data at all.
    const preview = bootPropsOf(await getHtml("/my/session/live-session?layout=default"));
    expect(preview.layout).toBeUndefined();
    expect(preview.initial).toBeUndefined();
    expect(html).not.toContain("other-session");
  });

  it("server-renders initial client component markup + hydration payload for projects", async () => {
    const html = await getHtml("/my/projects");
    expect(Array.isArray(bootPropsOf(html).initial)).toBe(true);
    expect(html).toMatch(/\/my\/project\//);
  });

  it("passes initial-shaped boot props on config and passkey routes", async () => {
    const config = bootPropsOf(await getHtml("/my/project/foo/config"));
    expect(config.name).toBe("foo");
    expect(config.initial).toHaveProperty("data");

    const passkey = bootPropsOf(await getHtml("/passkey"));
    expect(typeof passkey.initial).toBe("boolean");
  });

  it("renders the project picker when arriving from the schedule FAB", async () => {
    const html = await getHtml("/my/projects?from=schedule-add");
    expect(html).toContain("Choose a project for a new schedule item");
    expect(html).toContain('href="/my/schedule"');
    expect(html).toContain('id="project-filter"');
  });

  it("renders the project config page shell", async () => {
    const html = await getHtml("/my/project/foo/config");
    expect(html).toContain("Project config");
  });
});

describe("no global response compression", () => {
  // SSR HTML is gzipped by the page route itself (a buffered body, opt-in via
  // htmlResponse), never by a global middleware that would also catch streams.
  it("gzips SSR HTML per route, only when the client accepts gzip", async () => {
    const gz = await app.fetch(new Request("http://localhost/help", { headers: { "accept-encoding": "gzip" } }));
    expect(gz.status).toBe(200);
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    const plain = await app.fetch(new Request("http://localhost/help"));
    expect(plain.headers.get("content-encoding")).toBeNull();
  });

  it("leaves tunnel stream responses uncompressed", async () => {
    const res = await app.fetch(new Request("http://localhost/my/api/tunnel?stream=missing", {
      headers: { Cookie: authCookie, "accept-encoding": "gzip" },
    }));
    expect(res.headers.get("content-encoding")).toBeNull();
  });
});
