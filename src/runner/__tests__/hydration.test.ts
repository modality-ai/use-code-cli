import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inTurn } from "../../lib/__tests__/named-cases";

/**
 * /my/addon is a server-tree route: the page runs on the server and the
 * browser hydrates the decoded payload. These use the REAL pieces end to end:
 * the HTML comes from src/runner/server.ts (createApp), and D1 imports the
 * BUILT public/dist/my/addon/__ClientRoot.js and lets its own wrapper hydrate,
 * so a broken entry (e.g. one that imports itself and never hydrates) fails
 * here. D3 hydrates the same HTML from untransformed source (what the dev
 * bundle ships), composed as the wrapper composes it. Needs a current build.
 * The auto-lazy SSR parity cases live in src/lib/server/__tests__/server-auto-lazy.test.ts.
 * HOME comes from the test preload (temp dir).
 */

const FIXTURES = join(import.meta.dir, "fixtures");
const WEB = join(import.meta.dir, "..", "..", "web");
const REPO = join(import.meta.dir, "..", "..", "..");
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

interface AddonHydration {
  errors: string[];
  settled: boolean;
  attached: number;
}

const ADDON_ENTRY = join(REPO, "public", "dist", "my", "addon", "__ClientRoot.js");
const ADDON_LAYOUTS = [join(WEB, "my/layout.tsx"), join(WEB, "my/addon/layout.tsx")].join(",");

// The server HTML with the main column's text changed, payload untouched:
// the browser's tree no longer matches, so hydration MUST report it.
function corrupt(html: string): string {
  const out = html.replace('uppercase">Main</span></main>', 'uppercase">Mian</span></main>');
  if (out === html) throw new Error("control could not corrupt the server HTML");
  return out;
}

/** Send the server HTML to a hydrator that is already loading, and read its report. */
async function hydrate(p: Fixture, html: string): Promise<AddonHydration> {
  p.stdin.write(html);
  await p.stdin.end();
  return JSON.parse(await output(p));
}

async function addonCases() {
  const rootFile = join(tmp, "addon-ClientRoot.tsx");
  const bundleArgs = [join(FIXTURES, "hydration-bundle-client.ts"), ADDON_ENTRY];
  const sourceArgs = [join(FIXTURES, "hydration-source-client.ts"), "my/addon", ADDON_LAYOUTS, rootFile];
  // Start the server and all four hydrators together: each hydrator loads its
  // DOM while the server renders, and reads the HTML from stdin only then.
  const ssr = spawnFixture([join(FIXTURES, "hydration-route-ssr.ts"), "/my/addon"]);
  const [bundleP, bundleControlP, sourceP, sourceControlP] = [bundleArgs, bundleArgs, sourceArgs, sourceArgs].map(spawnFixture) as [
    Fixture,
    Fixture,
    Fixture,
    Fixture,
  ];
  try {
    // The browser root build-client stages for this route, from source. The
    // source hydrators import it only after reading stdin, so it is written first.
    const { buildClientGraph, buildServerTreeRootEntry, readLibSources, readWebSources } = await import(join(REPO, "tools", "build-client.ts"));
    const route = buildClientGraph(readWebSources(REPO), readLibSources(REPO)).routes.find((r: { routeDir: string }) => r.routeDir === "my/addon");
    writeFileSync(rootFile, buildServerTreeRootEntry("my/addon", route.clientModules, (f: string) => join(REPO, f)).generatedSource);
    const html = await output(ssr);
    const [bundle, bundleControl, source, sourceControl] = await Promise.all([
      hydrate(bundleP, html),
      hydrate(bundleControlP, corrupt(html)),
      hydrate(sourceP, html),
      hydrate(sourceControlP, corrupt(html)),
    ]);
    return { html, bundle, bundleControl, source, sourceControl };
  } finally {
    for (const p of [ssr, bundleP, bundleControlP, sourceP, sourceControlP]) p.kill();
  }
}

describe("server-tree route /my/addon: real server HTML hydrates", () => {
  let html = "";
  let bundle: AddonHydration;
  let bundleControl: AddonHydration;
  let source: AddonHydration;
  let sourceControl: AddonHydration;
  beforeAll(async () => {
    ({ html, bundle, bundleControl, source, sourceControl } = await addonCases());
  }, 30_000);

  it("the built entry and the untransformed source both hydrate the real server HTML with no mismatch", () => inTurn({
    "D1: the built __ClientRoot.js hydrates the real server HTML with no mismatch": () => {
      expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
      expect(html).toContain('id="__CLIENT_PROPS__"');
      expect([bundle.errors, bundle.settled]).toEqual([[], true]);
      // It really hydrated: the shell, both columns and the nav carry fibers.
      expect(bundle.attached).toBeGreaterThan(20);
    },
    "D3: the untransformed source tree (dev) hydrates the same HTML with no mismatch": () => {
      expect([source.errors, source.settled]).toEqual([[], true]);
      expect(source.attached).toBe(bundle.attached);
    },
  }));

  it("D2: control - server HTML that disagrees with the payload MUST report a hydration error", () => {
    expect(bundleControl.errors.join("\n")).toMatch(/#418|Hydration failed|didn't match/);
    expect(sourceControl.errors.join("\n")).toMatch(/#418|Hydration failed|didn't match/);
  });
});
