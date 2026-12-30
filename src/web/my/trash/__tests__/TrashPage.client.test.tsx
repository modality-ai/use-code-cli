import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import type { ScheduleEntry } from "../../../../lib/stores/helper/schedule-entry";
import { clickButton } from "../../schedule/__tests__/helpers";
import TrashPageClient from "../TrashPage.client";
import { installFakeSessionStorage, pinUrl } from "../../../../lib/testing/fake-session-storage";
import * as wayBack from "../../../../lib/web/return-point";

const scheduleTrashUrl = "/my/api/schedule?trash=1";
const inboxTrashUrl = "/my/api/push/inbox?status=trash&limit=50";
const inboxActionUrl = "/my/api/push/inbox";
const inboxEmptyUrl = "/my/api/push/inbox?trash=1";

type Recovery = { state: "ok" | "recovered" | "corrupt"; writesPaused: boolean };

interface RouteResponse {
  status?: number;
  ok?: boolean;
  body: unknown;
}

interface FetchCall {
  url: string;
  method?: string;
  body?: unknown;
}

interface InboxItem {
  id: string;
  title: string;
  body?: string;
  source?: string;
  createdAt: number;
  readAt?: number | null;
  deletedAt?: number | null;
}

function makeScheduleEntry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    id: "sched-trashed",
    origin: "user",
    clientId: "local-trashed",
    externalRef: null,
    project: "alpha",
    whatToDo: "Evening walk",
    notes: "Bring shoes",
    href: "/my/project/alpha",
    sessionIdOrName: "alpha",
    timing: { kind: "once", cron: "0 18 22 11 *", timeZone: "UTC" },
    enabled: true,
    runnable: true,
    startsAt: "2026-11-22T18:00:00.000Z",
    endsOn: "2026-11-22",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-23T09:00:00.000Z",
    completions: {},
    sessionId: null,
    dispatches: {},
    deletedAt: "2026-11-23T09:00:00.000Z",
    ...overrides,
  };
}

function schedulePayload(entries: ScheduleEntry[], recovery: Recovery = { state: "ok", writesPaused: false }) {
  return { success: true, data: { entries, count: entries.length, recovery } };
}

function makeInboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "notif-1",
    title: "Deploy finished",
    body: "Branch main deployed successfully.",
    source: "system",
    createdAt: Date.parse("2026-12-04T10:00:00Z"),
    readAt: null,
    deletedAt: Date.parse("2026-12-04T11:00:00Z"),
    ...overrides,
  };
}

function inboxTrashPayload(items: InboxItem[]) {
  return {
    success: true,
    data: {
      items,
      nextCursor: null,
      unreadCount: 0,
      totalActive: 1,
      totalTrash: items.length,
    },
  };
}

let originalFetch: typeof fetch;
let fetchCalls: FetchCall[];
let lastRender: ReturnType<typeof render> | null = null;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = [];
  lastRender = null;
});

afterEach(async () => {
  if (lastRender) {
    await act(() => { lastRender!.unmount(); });
    lastRender = null;
  }
  try {
    cleanIt({ withoutJsdom: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function installRoutes(routes: Record<string, RouteResponse | ((init?: RequestInit) => RouteResponse)>) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const route = routes[url];
    if (route) {
      const response = typeof route === "function" ? route(init) : route;
      return {
        ok: response.ok ?? (response.status ?? 200) < 400,
        status: response.status ?? 200,
        json: async () => response.body,
      };
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: `unexpected fetch: ${url}` }),
    };
  }) as unknown as typeof fetch;
}

const mount = async () => {
  let result!: ReturnType<typeof render>;
  await act(() => { result = render(<TrashPageClient />); });
  lastRender = result;
  return result;
};

describe("TrashPage.client", () => {
  it("renders both schedule and notification trash sections", async () => {
    installRoutes({
      [scheduleTrashUrl]: { body: schedulePayload([makeScheduleEntry()]) },
      [inboxTrashUrl]: { body: inboxTrashPayload([makeInboxItem()]) },
    });

    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
    await waitFor(() => (container.textContent ?? "").includes("Deploy finished"));

    expect(container.querySelector('[data-testid="trash-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="schedule-trash"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notification-trash"]')).not.toBeNull();
    expect(container.textContent).toContain("Schedule Trash");
    expect(container.textContent).toContain("Notification Trash");
    expect(container.textContent).toContain("1 schedule item");
    expect(container.textContent).toContain("1 notification");
  });

  it("empties both stores after confirmation naming both counts", async () => {
    let scheduleItems = [makeScheduleEntry()];
    let inboxItems = [makeInboxItem()];

    installRoutes({
      [scheduleTrashUrl]: (init) => {
        if (init?.method === "DELETE") {
          scheduleItems = [];
          return { body: { success: true, data: { removed: 1 } } };
        }
        return { body: schedulePayload(scheduleItems) };
      },
      [inboxTrashUrl]: () => ({ body: inboxTrashPayload(inboxItems) }),
      [inboxEmptyUrl]: () => {
        inboxItems = [];
        return { body: { success: true, data: { removed: 1 } } };
      },
    });

    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Deploy finished"));

    await clickButton(container, "Empty trash");
    await waitFor(() => (container.textContent ?? "").includes("Empty Trash?"));
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("1 schedule item");
    expect(dialog?.textContent).toContain("1 notification");
    expect(dialog?.textContent).toContain("Active inbox notifications will not be changed");

    const confirm = [...container.querySelectorAll('[role="dialog"] button')].find((n) => n.textContent?.trim() === "Empty trash") as HTMLButtonElement;
    await act(() => { confirm.click(); });

    await waitFor(() => fetchCalls.some((c) => c.url === inboxEmptyUrl && c.method === "DELETE"));
    expect(fetchCalls.some((c) => c.url === scheduleTrashUrl && c.method === "DELETE")).toBe(true);
    expect(fetchCalls.some((c) => c.url === inboxEmptyUrl && c.method === "DELETE")).toBe(true);
    await waitFor(() => (container.textContent ?? "").includes("Notification trash is empty."));
    expect(container.textContent).toContain("Trash is empty.");
  });

  it("cannot empty the trash while schedule writes are paused", async () => {
    installRoutes({
      [scheduleTrashUrl]: { body: schedulePayload([makeScheduleEntry()], { state: "corrupt", writesPaused: true }) },
      [inboxTrashUrl]: { body: inboxTrashPayload([makeInboxItem()]) },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
    await waitFor(() => (container.textContent ?? "").includes("Deploy finished"));
    const buttons = [...container.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "Empty trash");
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });

  it("shows partial failure naming which store failed and refreshes both lists", async () => {
    let scheduleItems = [makeScheduleEntry()];
    let inboxItems = [makeInboxItem()];

    installRoutes({
      [scheduleTrashUrl]: (init) => {
        if (init?.method === "DELETE") {
          return { status: 500, body: { success: false, error: "schedule boom" } };
        }
        return { body: schedulePayload(scheduleItems) };
      },
      [inboxTrashUrl]: () => ({ body: inboxTrashPayload(inboxItems) }),
      [inboxEmptyUrl]: () => {
        inboxItems = [];
        return { body: { success: true, data: { removed: 1 } } };
      },
    });

    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Deploy finished"));

    await clickButton(container, "Empty trash");
    await waitFor(() => (container.textContent ?? "").includes("Empty Trash?"));
    const confirm = [...container.querySelectorAll('[role="dialog"] button')].find((n) => n.textContent?.trim() === "Empty trash") as HTMLButtonElement;
    await act(() => { confirm.click(); });

    await waitFor(() => (container.textContent ?? "").includes("partially emptied"));
    const alert = container.querySelector('[data-testid="trash-page-error"]');
    expect(alert?.textContent).toContain("Schedule trash");
    expect(alert?.textContent).toContain("schedule boom");
    expect(alert?.textContent).not.toContain("Notification trash: ");
    expect(alert?.textContent).toContain("Refresh completed");

    // Refresh happened: schedule still present, notification trash now empty.
    expect(container.textContent).toContain("Evening walk");
    expect(container.textContent).toContain("Notification trash is empty.");
    expect(fetchCalls.filter((c) => c.url === scheduleTrashUrl && c.method !== "DELETE").length).toBeGreaterThanOrEqual(2);
    expect(fetchCalls.filter((c) => c.url === inboxTrashUrl).length).toBeGreaterThanOrEqual(2);
  });

  it("restores a notification from trash", async () => {
    let inboxItems = [makeInboxItem()];

    installRoutes({
      [scheduleTrashUrl]: { body: schedulePayload([]) },
      [inboxTrashUrl]: () => ({ body: inboxTrashPayload(inboxItems) }),
      [inboxActionUrl]: (init) => {
        const body = JSON.parse(String(init?.body)) as { action?: string; ids?: string[] };
        expect(body.action).toBe("restore");
        expect(body.ids).toEqual(["notif-1"]);
        inboxItems = [];
        return { body: { success: true, data: { action: "restore", updated: 1 } } };
      },
    });

    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Deploy finished"));

    await clickButton(container, "Restore");
    await waitFor(() => (container.textContent ?? "").includes("Notification trash is empty."));
    expect(container.textContent).toContain("Restored notification");
  });
});

describe("way back (Phase 20)", () => {
  let fake: ReturnType<typeof installFakeSessionStorage>;
  let unpin: () => void = () => {};
  beforeEach(() => {
    fake = installFakeSessionStorage();
    unpin = pinUrl("http://localhost/my/trash");
    wayBack.resetReturnPointForTests();
  });
  afterEach(() => {
    fake.restore();
    unpin();
    wayBack.resetReturnPointForTests();
  });

  it("passes returnFor (its own key) and registers the human label 'Trash'", async () => {
    const here = wayBack.herePath("/x");
    expect(here).toBe("/my/trash");
    wayBack.recordNavigation("/my/sessions", here);
    const { container } = await mount();
    await act(() => {}, 10);
    const chip = container.querySelector("[data-crumb-chip]");
    expect(chip?.getAttribute("href")).toBe("/my/sessions");
    // A page left from here offers its human label, never a raw path.
    wayBack.recordNavigation(here, "/my/elsewhere");
    const rec = wayBack.originOf("/my/elsewhere");
    expect(rec?.label).toBe('Trash');
    expect(rec?.label).not.toContain("/");
  });
});
