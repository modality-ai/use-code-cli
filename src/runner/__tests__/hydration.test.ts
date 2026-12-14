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
  // HYDRATION_WAIT_ALL: the SSR fixture renders every Suspense boundary to
  // completion, so the HTML it hands the hydrator is the finished document
  // rather than a shell with pending boundaries (a streaming timing artifact).
  return Bun.spawn([process.execPath, ...args], {
    env: { ...process.env, HYDRATION_WAIT_ALL: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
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
): Promise<{ html: string } & Hydration> {
  const hydrator = spawnFixture([join(FIXTURES, "hydration-client.ts"), bundle, client]);
  try {
    const html = await output(spawnFixture([join(FIXTURES, "hydration-ssr.ts"), mode, page, JSON.stringify(props)]));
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
  // The layout tree: its lazy boundaries (ChatInput, the switcher strip) are
  // what the auto-lazy transform rewrites, so this is what must hydrate.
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
    // The lazy ChatInput boundary is present in the server HTML too. It may
    // still be pending when the stream ends (<!--$?--> plus the hidden
    // recovery div) or already resolved (<!--$-->), depending on whether the
    // chunk resolved during the render - both are a boundary in the HTML.
    expect(session.html).toMatch(/<!--\$\??-->/);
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
    // The layout renderer has Suspense boundaries of its own (they resolve),
    // so assert on the auto-lazy signature: no *pending* boundary, which is
    // what a lazy() chunk that the server did not preload leaves behind.
    expect(dev.html).not.toMatch(/<!--\$\?-->/);
    expect([dev.errors, dev.settled]).toEqual([[], true]);
  });

  it("harness detects the bug: untransformed SSR + production bundle mismatches", () => {
    expect(plain.errors.some((e) => /Hydration failed|didn't match/i.test(e))).toBe(true);
  });
});

describe("clientBundleIsAutoLazy (the served bundle's marker is the only source)", () => {
  const dir = () => mkdtempSync(join(tmp, "dist-"));
  it("marker true: the served bundle is transformed, so SSR transforms", () => {
    const prod = dir();
    writeFileSync(join(prod, "client-build.json"), JSON.stringify({ autoLazy: true }));
    expect(clientBundleIsAutoLazy(prod)).toBe(true);
  });
  it("marker false: no transform, even with a stale production preloads file", () => {
    const dev = dir();
    writeFileSync(join(dev, "client-build.json"), JSON.stringify({ autoLazy: false }));
    // A prod build's preloads left behind must not override the dev marker:
    // the marker describes the bundle actually being served.
    writeFileSync(join(dev, "client-preloads.json"), "{}");
    expect(clientBundleIsAutoLazy(dev)).toBe(false);
  });
  it("no marker (mid-build, or a bundle from before the marker): no transform", () => {
    const old = dir();
    writeFileSync(join(old, "client-preloads.json"), "{}");
    expect(clientBundleIsAutoLazy(old)).toBe(false);
    expect(clientBundleIsAutoLazy(dir())).toBe(false);
  });
  it("a corrupt marker is no marker", () => {
    const bad = dir();
    writeFileSync(join(bad, "client-build.json"), "{not json");
    expect(clientBundleIsAutoLazy(bad)).toBe(false);
  });
});
