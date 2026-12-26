import { readFileSync } from "node:fs";
import React from "react";
import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createApp } from "../server";
import * as sessions from "../../lib/sessions";
import * as scripts from "../../scripts/index";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";
import { renderDocument } from "../../web/layout";

const readSessionsSpy = spyOn(sessions, "readSessions").mockResolvedValue([{ name: "use-code-cli-51", pid: 12345, online: true, sessionId: "sid", status: "active", updatedAt: Date.now() } as any]);
const executeSpy = spyOn(scripts.aiTool, "execute").mockImplementation(async (props: any) => {
  if (props?.command === "projects") return { success: true, data: [{ dir: "demo", cwd: "/tmp/demo", sessions: 1, active: 1 }] } as any;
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
      ["/my/notifications", "/dist/my/notifications/__ClientRoot.js"],
      ["/my/project/foo", "/dist/my/project/[name]/ProjectExec.client.js"],
      ["/my/project/foo/config", "/dist/my/project/[name]/config/ProjectConfig.client.js"],
      ["/my/projects", "/dist/my/projects/ProjectsApp.client.js"],
      ["/my/schedule", "/dist/my/schedule/ScheduleApp.client.js"],
      ["/my/schedule/add", "/dist/my/schedule/add/ScheduleAddPage.client.js"],
      ["/my/trash", "/dist/my/trash/__ClientRoot.js"],
      ["/my/session/foo", "/dist/my/session/[name]/SessionView.client.js"],
      ["/my/sessions", "/dist/my/sessions/SessionsApp.client.js"],
      ["/my/tunnel", "/dist/my/tunnel/TunnelApp.client.js"],
      ["/my/uploads", "/dist/my/uploads/__ClientRoot.js"],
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
    expect(bootPropsOf(html).name).toBe("use-code-cli-51");
    expect(bootPropsOf(html).initial).toHaveProperty("data");
    expect(html).not.toContain("<div><script>window.__SESSION_VIEW__");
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
    // Phase 20 §2: the picker's trail is "Schedule / Choose a project"; the help line names the purpose.
    expect(html).toContain(">Choose a project</h1>");
    expect(html).toContain("Pick a project, then add a schedule item for it.");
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

describe("Phase 21: the sidebar's collapse state is in the first paint", () => {
  const htmlWith = async (path: string, extra: string) =>
    await (await app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: `${authCookie}${extra}` } }))).text();
  const toggles = (html: string) => html.match(/<input[^>]*id="sidebar-toggle"[^>]*>/g) ?? [];

  it("cookie ucc-sidebar=collapsed → checked; no cookie or another value → not", async () => {
    for (const path of ["/my/sessions", "/my/projects", "/my/addon"]) {
      const collapsed = toggles(await htmlWith(path, "; ucc-sidebar=collapsed"));
      const open = toggles(await htmlWith(path, ""));
      const other = toggles(await htmlWith(path, "; ucc-sidebar=open"));
      expect(collapsed).toHaveLength(1);
      expect(open).toHaveLength(1);
      expect(other).toHaveLength(1);
      expect(collapsed[0]).toContain("checked");
      expect(open[0]).not.toContain("checked");
      expect(other[0]).not.toContain("checked");
    }
  });

  it("#root is a flex column below lg and has no leftover top margin for the old fixed bar", async () => {
    const html = await getHtml("/my/sessions");
    const root = /<div id="root" class="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(root).toContain("max-lg:flex max-lg:flex-col");
    expect(root).not.toContain("max-lg:mt-12");
  });
});


describe("S3b: every SSR form field has an id or name (Chrome's form-field issue)", () => {
  const PAGES = ["/my/schedule", "/my/trash", "/my/notifications", "/my/uploads", "/my/sessions", "/my/sessions/new", "/my/projects", "/my/tunnel", "/my/addon"];
  for (const path of PAGES) {
    it(path, async () => {
      const html = await getHtml(path);
      const fields = html.match(/<(input|select|textarea)\b[^>]*>/g) ?? [];
      const bare = fields.filter((t) => !/\s(id|name)="[^"]+"/.test(t));
      expect(bare).toEqual([]);
    });
  }
});
