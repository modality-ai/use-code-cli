import React from "react";
import { describe, expect, it } from "bun:test";
import { createApp } from "../server";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";

/**
 * Nested layouts end to end. Layouts are server components, so they compose
 * around server-only pages only: src/web/my/layout.tsx wraps /my/addon
 * (outermost first, page innermost). A client-bundled route under the same
 * tree (/my/sessions) keeps #root's Suspense marker: its layout is skipped,
 * never wrapped around AppShell - and /my/addon, which has a client bundle for
 * its resizer, is served the same way.
 */
const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const getHtml = async (path: string) =>
  await (await app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie } }))).text();

describe("nested layouts", () => {
  it("skips nested layouts for /my/addon: its resizer makes it a client route", async () => {
    const html = await getHtml("/my/addon");
    // #root opens with AjaxPage's marker and the page renders inside AppShell.
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
    expect(html).toContain('data-column="main"');
    // my/layout.tsx exists above this route but must not wrap the shell.
    expect(html).not.toContain('data-layout="my"');
  });

  it("never wraps a page in a layout from another branch", async () => {
    const html = await getHtml("/my/addon");
    expect(html).not.toContain('data-layout="my/session/[name]"');
  });

  it("keeps #root's Suspense marker on client routes instead of wrapping the shell", async () => {
    const html = await getHtml("/my/sessions");
    // The invariant AppShell depends on: #root opens with AjaxPage's marker.
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
    // my/layout.tsx exists above this route but must not be in this document.
    expect(html).not.toContain('data-layout="my"');
  });
});
