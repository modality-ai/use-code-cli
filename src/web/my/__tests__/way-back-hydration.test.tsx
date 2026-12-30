import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { installFakeSessionStorage, pinUrl } from "../../../lib/testing/fake-session-storage";
import { recordNavigation, resetReturnPointForTests } from "../../../lib/web/return-point";
import NotificationsApp from "../notifications/NotificationsApp.client";
import TrashPageClient from "../trash/TrashPage.client";
import SessionsApp from "../sessions/SessionsApp.client";
import ScheduleApp from "../schedule/ScheduleApp.client";
import ScheduleDetail from "../schedule/[id]/ScheduleDetail.client";
import SessionView from "../session/[name]/SessionView.client";
import ProjectsApp from "../projects/ProjectsApp.client";
import ProjectExec from "../project/[name]/ProjectExec.client";
import ProjectConfig from "../project/[name]/config/ProjectConfig.client";
import ScheduleAddPage from "../schedule/add/ScheduleAddPage.client";
import CreateSessionPage from "../sessions/new/CreateSessionPage.client";
import { named } from "../../../lib/__tests__/named-cases";

/**
 * Phase 20: pages that pass `returnFor` must hydrate their own server HTML
 * with no mismatch, even when this tab has a way back on file (the marker and
 * the chip appear only after mount). A server still running pre-Phase-20 code
 * against new bundles does mismatch; that is a deploy matter, not this.
 */
const pages: Array<[string, string, () => React.ReactElement]> = [
  ["notifications", "/my/notifications", () => <NotificationsApp />],
  ["trash", "/my/trash", () => <TrashPageClient />],
  ["sessions", "/my/sessions", () => <SessionsApp initial={[]} />],
  ["schedule", "/my/schedule", () => <ScheduleApp />],
  ["schedule item", "/my/schedule/sched_x", () => <ScheduleDetail id="sched_x" navigate={() => {}} confirmDelete={() => false} />],
  ["projects", "/my/projects", () => <ProjectsApp initial={[]} />],
  ["projects picker (session-create)", "/my/projects?from=session-create", () => <ProjectsApp initial={[]} mode="session-create" />],
  ["projects picker (schedule-add)", "/my/projects?from=schedule-add", () => <ProjectsApp initial={[]} mode="schedule-add" />],
  ["project", "/my/project/foo", () => <ProjectExec name="foo" />],
  ["project config", "/my/project/foo/config", () => <ProjectConfig name="foo" initial={{ success: true, data: { cwd: "/w/foo" } } as any} />],
  ["schedule add", "/my/schedule/add?project=%2Fw%2Ffoo", () => <ScheduleAddPage date="2026-12-25" project="/w/foo" navigate={() => {}} />],
  ["new session", "/my/sessions/new?project=%2Fw%2Ffoo", () => <CreateSessionPage project="/w/foo" navigate={() => {}} />],
  [
    "session page",
    "/my/session/id-peter",
    () => (
      <SessionView
        name="peter"
        initial={{ success: true, data: { name: "peter", sessionId: "id-peter", entries: [], online: true, status: "idle" } } as any}
      />
    ),
  ],
];

let fake: ReturnType<typeof installFakeSessionStorage>;
let unpin: () => void = () => {};
let originalFetch: typeof fetch;
beforeEach(() => {
  // Ensure the happy-dom window exists, then keep every request pending.
  render(<div />);
  cleanIt({ withoutJsdom: true });
  fake = installFakeSessionStorage();
  resetReturnPointForTests();
  originalFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  unpin();
  fake.restore();
  resetReturnPointForTests();
  globalThis.fetch = originalFetch;
  document.body.innerHTML = "";
});

async function hydrateErrors(el: () => React.ReactElement, html?: string): Promise<string[]> {
  const host = document.createElement("div");
  host.innerHTML = html ?? renderToString(el());
  document.body.appendChild(host);
  const errors: string[] = [];
  let root: ReturnType<typeof hydrateRoot> | undefined;
  await act(() => {
    root = hydrateRoot(host, el(), { onRecoverableError: (e: unknown) => void errors.push(String((e as Error)?.message ?? e)) });
  }, 30);
  await act(() => root?.unmount(), 5);
  host.remove();
  return errors;
}

describe("way-back pages hydrate their own server HTML", () => {
  it("every page, with a way back on file", async () => {
    for (const [name, path, el] of pages) await named(name, async () => {
      unpin();
      resetReturnPointForTests();
      unpin = pinUrl("http://localhost" + path);
      recordNavigation("/my/elsewhere", path);
      expect(await hydrateErrors(el)).toEqual([]);
    });
  });

  it("control: HTML from the static trail (pre-Phase-20 server) MUST mismatch", async () => {
    unpin = pinUrl("http://localhost/my/notifications");
    const html = renderToString(<NotificationsApp />).replace(
      /<nav aria-label="Breadcrumb" class="[^"]*">/,
      '<nav aria-label="Breadcrumb" class="flex items-center gap-2">',
    );
    // Same nav, other classes: React reports attribute drift only in dev, so
    // corrupt the text as an old server would differ (the old session h1).
    const stale = html.replace(">Notifications</h1>", ">Notificationz</h1>");
    expect(stale).not.toBe(html);
    expect((await hydrateErrors(() => <NotificationsApp />, stale)).length).toBeGreaterThan(0);
  });
});
