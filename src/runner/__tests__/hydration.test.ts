import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientBundleIsAutoLazy } from "../server-auto-lazy";

/**
 * Regression for React #418 on /my/session/<id> (and /my/schedule/add):
 * the production client bundle auto-lazies heavy imports (lazy + Suspense),
 * but the src/ server rendered them eagerly, so server HTML and the client
 * tree disagreed. Each case renders the server HTML in one process and
 * hydrates it with the browser-shaped tree in another (one transform per
 * module cache). All cases run concurrently in beforeAll; the tests only
 * assert. HOME comes from the test preload (temp dir).
 */

const FIXTURES = join(import.meta.dir, "fixtures");
const WEB = join(import.meta.dir, "..", "..", "web");
const tmp = mkdtempSync(join(tmpdir(), "ucc-hydration-"));

type Fixture = Bun.Subprocess<"pipe", "pipe", "pipe">;

function spawnFixture(args: string[]): Fixture {
  return Bun.spawn([process.execPath, ...args], { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
}

async function output(p: Fixture): Promise<string> {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`fixture failed (${code}): ${err.slice(0, 2000)}`);
  return out;
}

interface Hydration {
  errors: string[];
  settled: boolean;
  /** Lazy chunks the fixture found in the auto-lazy output and preloaded. */
  lazyChunks: number;
}

/**
 * SSR in one process, then hydrate that HTML in another. Both start together:
 * the hydrate process loads its modules while SSR renders, then reads the HTML
 * from stdin, so the two startups overlap instead of running back to back.
 */
async function roundTrip(
  mode: "server-prod" | "server-dev" | "plain",
  page: string,
  props: unknown,
  bundle: "prod" | "dev",
  client: string,
  layouts: string[] = [],
): Promise<{ html: string } & Hydration> {
  const layoutArg = layouts.length ? [layouts.join(",")] : [];
  const hydrator = spawnFixture([join(FIXTURES, "hydration-client.ts"), bundle, client, ...layoutArg]);
  try {
    const html = await output(
      spawnFixture([join(FIXTURES, "hydration-ssr.ts"), mode, page, JSON.stringify(props), ...layoutArg]),
    );
    hydrator.stdin.write(html);
    await hydrator.stdin.end();
    return { html, ...(JSON.parse(await output(hydrator)) as Hydration) };
  } finally {
    hydrator.kill();
  }
}

const SESSION_PAGE = join(WEB, "my/session/[name]/page.tsx");
const SESSION_CLIENT = join(WEB, "my/session/[name]/SessionView.client.tsx");
const SESSION_PROPS = {
  name: "alpha",
  initial: {
    success: true,
    data: {
      name: "alpha",
      entries: [{ id: 1, role: "user", text: "hi" }, { id: 2, role: "assistant", text: "hello" }],
      online: true,
      status: "idle",
      sessionId: "id-alpha",
      cwd: "/repo/x",
      hero: "PETER",
      // SSR reserves the switcher strip with a placeholder row (no pop-in).
      projectSize: 3,
    },
  },
};
const SCHEDULE_PAGE = join(WEB, "my/schedule/add/page.tsx");
const SCHEDULE_CLIENT = join(WEB, "my/schedule/add/ScheduleAddPage.client.tsx");
const SCHEDULE_PROPS = { date: "2026-12-09" };

describe("SSR/hydration parity with the production (auto-lazy) bundle", () => {
  let session: Awaited<ReturnType<typeof roundTrip>>;
  let schedule: Awaited<ReturnType<typeof roundTrip>>;
  let dev: Awaited<ReturnType<typeof roundTrip>>;
  let plain: Awaited<ReturnType<typeof roundTrip>>;
  beforeAll(async () => {
    [session, schedule, dev, plain] = await Promise.all([
      roundTrip("server-prod", SESSION_PAGE, SESSION_PROPS, "prod", SESSION_CLIENT),
      roundTrip("server-prod", SCHEDULE_PAGE, SCHEDULE_PROPS, "prod", SCHEDULE_CLIENT),
      roundTrip("server-dev", SESSION_PAGE, SESSION_PROPS, "dev", SESSION_CLIENT),
      roundTrip("plain", SESSION_PAGE, SESSION_PROPS, "prod", SESSION_CLIENT),
    ]);
  }, 30_000);

  it("/my/session/<id>: server HTML hydrates with no mismatch", () => {
    // The lazy ChatInput boundary is present in the server HTML too.
    expect(session.html).toContain("<!--$-->");
    // The strip placeholder is in the first HTML and hydrates cleanly too.
    expect(session.html).toContain("data-switcher-placeholder");
    expect([session.errors, session.settled]).toEqual([[], true]);
    // Zero would mean the fixture's lazy-import regex no longer matches
    // tools/auto-lazy output: nothing preloaded, so "settled" could fire while
    // a Suspense boundary is still loading and hide a mismatch inside it.
    expect(session.lazyChunks).toBeGreaterThan(0);
  });

  it("/my/schedule/add: server HTML hydrates with no mismatch", () => {
    expect([schedule.errors, schedule.settled]).toEqual([[], true]);
  });

  it("dev bundle (untransformed) still hydrates: SSR stays untransformed", () => {
    expect(dev.html).not.toContain("<!--$-->");
    expect([dev.errors, dev.settled]).toEqual([[], true]);
  });

  it("harness detects the bug: untransformed SSR + production bundle mismatches", () => {
    expect(plain.errors.some((e) => /Hydration failed|didn't match/i.test(e))).toBe(true);
  });
});

/**
 * /my/addon is a server-tree route: the page runs on the server and the
 * browser hydrates the decoded payload. These use the REAL pieces end to end:
 * the HTML comes from src/runner/server.ts (createApp), and D1 imports the
 * BUILT public/dist/my/addon/__ClientRoot.js and lets its own wrapper hydrate,
 * so a broken entry (e.g. one that imports itself and never hydrates) fails
 * here. D3 hydrates the same HTML from untransformed source (what the dev
 * bundle ships), composed as the wrapper composes it. Needs a current build.
 */
describe("server-tree route /my/addon: real server HTML hydrates", () => {
  const REPO = join(import.meta.dir, "..", "..", "..");
  const ENTRY = join(REPO, "public", "dist", "my", "addon", "__ClientRoot.js");
  const LAYOUTS = [join(WEB, "my/layout.tsx"), join(WEB, "my/addon/layout.tsx")].join(",");
  // The server HTML with the main column's text changed, payload untouched:
  // the browser's tree no longer matches, so hydration MUST report it.
  const corrupt = (html: string) => {
    const out = html.replace('uppercase">Main</span></main>', 'uppercase">Mian</span></main>');
    if (out === html) throw new Error("control could not corrupt the server HTML");
    return out;
  };
  const hydrate = async (args: string[], html: string): Promise<Hydration & { attached: number }> => {
    const p = spawnFixture(args);
    p.stdin.write(html);
    await p.stdin.end();
    return JSON.parse(await output(p));
  };
  let html = "";
  let bundle: Hydration & { attached: number };
  let bundleControl: Hydration & { attached: number };
  let source: Hydration & { attached: number };
  let sourceControl: Hydration & { attached: number };
  beforeAll(async () => {
    html = await output(spawnFixture([join(FIXTURES, "hydration-route-ssr.ts"), "/my/addon"]));
    // The browser root build-client stages for this route, from source.
    const { buildClientGraph, buildServerTreeRootEntry, readWebSources } = await import(join(REPO, "tools", "build-client.ts"));
    const route = buildClientGraph(readWebSources(REPO)).routes.find((r: { routeDir: string }) => r.routeDir === "my/addon");
    const rootFile = join(tmp, "addon-ClientRoot.tsx");
    writeFileSync(rootFile, buildServerTreeRootEntry("my/addon", route.clientModules, (f: string) => join(REPO, f)).generatedSource);
    const bundleArgs = [join(FIXTURES, "hydration-bundle-client.ts"), ENTRY];
    const sourceArgs = [join(FIXTURES, "hydration-source-client.ts"), "my/addon", LAYOUTS, rootFile];
    [bundle, bundleControl, source, sourceControl] = await Promise.all([
      hydrate(bundleArgs, html),
      hydrate(bundleArgs, corrupt(html)),
      hydrate(sourceArgs, html),
      hydrate(sourceArgs, corrupt(html)),
    ]);
  }, 30_000);

  it("D1: the built __ClientRoot.js hydrates the real server HTML with no mismatch", () => {
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
    expect(html).toContain('id="__CLIENT_PROPS__"');
    expect([bundle.errors, bundle.settled]).toEqual([[], true]);
    // It really hydrated: the shell, both columns and the nav carry fibers.
    expect(bundle.attached).toBeGreaterThan(20);
  });

  it("D2: control - server HTML that disagrees with the payload MUST report a hydration error", () => {
    expect(bundleControl.errors.join("\n")).toMatch(/#418|Hydration failed|didn't match/);
    expect(sourceControl.errors.join("\n")).toMatch(/#418|Hydration failed|didn't match/);
  });

  it("D3: the untransformed source tree (dev) hydrates the same HTML with no mismatch", () => {
    expect([source.errors, source.settled]).toEqual([[], true]);
    expect(source.attached).toBe(bundle.attached);
  });
});

describe("clientBundleIsAutoLazy", () => {
  const dir = () => mkdtempSync(join(tmp, "dist-"));
  it("reads the build marker", () => {
    const prod = dir();
    writeFileSync(join(prod, "client-build.json"), JSON.stringify({ autoLazy: true }));
    expect(clientBundleIsAutoLazy(prod)).toBe(true);
    const dev = dir();
    writeFileSync(join(dev, "client-build.json"), JSON.stringify({ autoLazy: false }));
    // Even a stale preloads file must not override an explicit dev marker.
    writeFileSync(join(dev, "client-preloads.json"), "{}");
    expect(clientBundleIsAutoLazy(dev)).toBe(false);
  });
  it("falls back to client-preloads.json (older production builds) when no marker", () => {
    const old = dir();
    writeFileSync(join(old, "client-preloads.json"), "{}");
    expect(clientBundleIsAutoLazy(old)).toBe(true);
    expect(clientBundleIsAutoLazy(dir())).toBe(false);
  });
});
