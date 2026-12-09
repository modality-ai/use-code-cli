import { describe, expect, it } from "bun:test";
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
 * module cache). HOME comes from the test preload (temp dir).
 */

const FIXTURES = join(import.meta.dir, "fixtures");
const WEB = join(import.meta.dir, "..", "..", "web");
const tmp = mkdtempSync(join(tmpdir(), "ucc-hydration-"));

function run(args: string[]): string {
  const p = Bun.spawnSync([process.execPath, ...args], { env: process.env, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`fixture failed (${p.exitCode}): ${p.stderr.toString().slice(0, 2000)}`);
  return p.stdout.toString();
}

function ssr(mode: "server-prod" | "server-dev" | "plain", page: string, props: unknown): string {
  return run([join(FIXTURES, "hydration-ssr.ts"), mode, page, JSON.stringify(props)]);
}

let n = 0;
function hydrate(bundle: "prod" | "dev", client: string, html: string): string[] {
  const file = join(tmp, `page-${n++}.html`);
  writeFileSync(file, html);
  return JSON.parse(run([join(FIXTURES, "hydration-client.ts"), bundle, client, file])).errors;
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
    },
  },
};
const SCHEDULE_PAGE = join(WEB, "my/schedule/add/page.tsx");
const SCHEDULE_CLIENT = join(WEB, "my/schedule/add/ScheduleAddPage.client.tsx");
const SCHEDULE_PROPS = { date: "2026-12-09" };

describe("SSR/hydration parity with the production (auto-lazy) bundle", () => {
  it("/my/session/<id>: server HTML hydrates with no mismatch", () => {
    const html = ssr("server-prod", SESSION_PAGE, SESSION_PROPS);
    // The lazy ChatInput boundary is present in the server HTML too.
    expect(html).toContain("<!--$-->");
    expect(hydrate("prod", SESSION_CLIENT, html)).toEqual([]);
  }, 30_000);

  it("/my/schedule/add: server HTML hydrates with no mismatch", () => {
    const html = ssr("server-prod", SCHEDULE_PAGE, SCHEDULE_PROPS);
    expect(hydrate("prod", SCHEDULE_CLIENT, html)).toEqual([]);
  }, 30_000);

  it("dev bundle (untransformed) still hydrates: SSR stays untransformed", () => {
    const html = ssr("server-dev", SESSION_PAGE, SESSION_PROPS);
    expect(html).not.toContain("<!--$-->");
    expect(hydrate("dev", SESSION_CLIENT, html)).toEqual([]);
  }, 30_000);

  it("harness detects the bug: untransformed SSR + production bundle mismatches", () => {
    const html = ssr("plain", SESSION_PAGE, SESSION_PROPS);
    const errors = hydrate("prod", SESSION_CLIENT, html);
    expect(errors.some((e) => /Hydration failed|didn't match/i.test(e))).toBe(true);
  }, 30_000);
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
