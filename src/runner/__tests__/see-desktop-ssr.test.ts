import { describe, expect, it } from "bun:test";
import { createApp } from "../server";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";

/**
 * /my/see-desktop rendered through the real app: its server page passes
 * DesktopPanel ("use client") to the tree, which must reach the payload as a
 * client reference. It failed once the page and DesktopPanel were evaluated
 * again while the server-tree route cache survived (as under bun --hot): a
 * registry of the old instances called DesktopPanel as a server component
 * ("Invalid hook call"). That re-evaluation is covered deterministically in
 * src/lib/server/__tests__/server-tree-page.test.tsx; this is the end-to-end check.
 */
const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;

describe("/my/see-desktop SSR through app.fetch", () => {
  it("renders 200 with DesktopPanel as a client reference", async () => {
    const res = await app.fetch(new Request("http://localhost/my/see-desktop", { headers: { Cookie: authCookie } }));
    const html = await res.text();
    expect(html).not.toContain("Invalid hook call");
    expect(res.status).toBe(200);
    expect(html).toContain("src/web/my/see-desktop/DesktopPanel.client.tsx#DesktopPanel");
  });
});
