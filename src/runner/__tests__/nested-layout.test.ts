import { describe, expect, it } from "bun:test";
import { createApp } from "../server";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";

/**
 * Nested layouts end to end (Next.js convention): a layout.tsx wraps its own
 * dir's page and every page below it, outermost first. Server-only pages get
 * them around the page; client routes get them INSIDE AppShell, so #root still
 * opens with AjaxPage's Suspense marker, and the route's browser entry wraps
 * the page in the same layouts (tools/build-client.ts) so hydration matches.
 */
const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const getHtml = async (path: string) =>
  await (await app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie } }))).text();

describe("nested layouts", () => {
  it("wraps the client route /my/addon in my/layout.tsx then my/addon/layout.tsx", async () => {
    const html = await getHtml("/my/addon");
    // #root opens with AjaxPage's marker: the layouts sit inside AppShell.
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
    const my = html.indexOf('data-layout="my"');
    const shell = html.indexOf("data-addon-shell");
    const main = html.indexOf('data-column="main"');
    expect(my).toBeGreaterThan(html.indexOf('id="root"'));
    // Outermost first, page innermost.
    expect(shell).toBeGreaterThan(my);
    expect(main).toBeGreaterThan(shell);
  });

  it("never wraps a page in a layout from another branch", async () => {
    const html = await getHtml("/my/addon");
    expect(html).not.toContain('data-layout="my/session/[name]"');
  });

  it("applies my/layout.tsx to other client routes under /my, inside #root's Suspense marker", async () => {
    const html = await getHtml("/my/sessions");
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
    expect(html).toContain('data-layout="my"');
    expect(html.match(/<html/g)).toHaveLength(1);
  });

  it("no longer warns that layouts are skipped", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      await getHtml("/my/addon");
    } finally {
      console.warn = original;
    }
    expect(warnings.filter((w) => w.includes("nested layouts skipped"))).toEqual([]);
  });
});
