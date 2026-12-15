import { describe, expect, it } from "bun:test";
import { createApp } from "../../../../runner/server";
import { issueSession, SESSION_COOKIE } from "../../../../lib/web/auth";

/**
 * /my/addon end to end through the real router: the route resolves, its page
 * title comes from the route path (pageTitle metadata), and the shell's three
 * column containers are in the server HTML.
 *
 * The page is server-rendered but not server-only: the rails are resized by a
 * client root (AddonResizer.client.tsx), so the HTML carries its module script
 * and boot props. The shell itself must still be complete without them.
 */
const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const getHtml = async (path: string) =>
  await (await app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie } }))).text();

describe("/my/addon route", () => {
  it("renders the three column shell with the route as page title", async () => {
    const html = await getHtml("/my/addon");
    expect(html).toContain("<title>my/addon</title>");
    expect(html).toContain('data-column="main"');
    expect(html).toContain('data-column="aside"');
    expect(html).toContain("data-addon-shell");
    expect(html).toContain('data-resize="nav"');
    expect(html).toContain('data-resize="aside"');
  });

  it("loads the resizer as the route's client root", async () => {
    const html = await getHtml("/my/addon");
    expect(html).toContain('id="__CLIENT_PROPS__"');
    expect(html).toMatch(/<script type="module" src="\/dist\/my\/addon\/AddonResizer\.client\.js/);
  });

  it("renders the nav rail in the shell, beside the page", async () => {
    const html = await getHtml("/my/addon");
    const mainAt = html.indexOf('data-column="main"');
    expect(mainAt).toBeGreaterThan(-1);
    // AppShell renders the rail: client routes do not get nested layouts.
    expect(html.indexOf('id="side-nav"')).toBeGreaterThan(mainAt);
    // The document shell stays outermost and single.
    expect(html.match(/<!DOCTYPE html>/g)).toHaveLength(1);
    expect(html.match(/<html/g)).toHaveLength(1);
  });
});
