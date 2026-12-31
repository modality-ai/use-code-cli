import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import type { ScheduleEntry } from "../../../../../lib/stores/helper/schedule-entry";
import { clickButton, query } from "../../__tests__/helpers";
import ScheduleTrashApp from "../ScheduleTrashApp.client";
import { named } from "../../../../../lib/__tests__/named-cases";

const trashUrl = "/my/api/schedule?trash=1";
const patchUrl = "/my/api/schedule";

type Recovery = { state: "ok" | "recovered" | "corrupt"; writesPaused: boolean };

function makeEntry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    id: "trashed_once",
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

function payload(
  entries: ScheduleEntry[],
  recovery: Recovery = { state: "ok", writesPaused: false },
) {
  return { success: true, data: { entries, count: entries.length, recovery } };
}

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

let originalFetch: typeof fetch;
let fetchCalls: FetchCall[];
let confirmMessages: string[];
let approved: boolean;
let lastRender: ReturnType<typeof render> | null = null;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = [];
  confirmMessages = [];
  approved = true;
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

function installRoutes(
  routes: Record<string, RouteResponse | ((init?: RequestInit) => RouteResponse)>,
) {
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
  await act(() => {
    result = render(
      <ScheduleTrashApp
        navigate={() => {}}
        confirmAction={(message) => { confirmMessages.push(message); return approved; }}
      />,
    );
  });
  lastRender = result;
  return result;
};

/** INFO: Resets routes and state between two cases of one test; each case installs its own routes. */
const fresh = async () => {
  await act(() => { lastRender?.unmount(); });
  lastRender = null;
  cleanIt({ withoutJsdom: true });
  fetchCalls = [];
  confirmMessages = [];
  approved = true;
};
describe("ScheduleTrashApp.client", () => {
  it("lists the trashed entries with their detail links, or says it is empty", async () => {
    await named("loads and lists trashed domain-1 entries with heading and detail links", async () => {
      const first = makeEntry();
      const second = makeEntry({
        id: "trashed_routine",
        whatToDo: "Morning stretch",
        project: "beta",
        timing: { kind: "routine", cron: "0 8 * * 1,2,3", timeZone: "UTC" },
        deletedAt: "2026-11-24T10:00:00.000Z",
        updatedAt: "2026-11-24T10:00:00.000Z",
      });
      installRoutes({ [trashUrl]: { body: payload([first, second]) } });

      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Morning stretch"));

      expect(container.textContent).toContain("Schedule Trash");

      expect(fetchCalls[0]?.url).toBe(trashUrl);
      const rows = [...container.querySelectorAll('[data-testid="trash-entry"]')];
      expect(rows).toHaveLength(2);
      expect(rows[0]?.textContent).toContain("Evening walk");
      expect(rows[0]?.textContent).toContain("alpha");
      expect(rows[0]?.textContent).toContain("Nov 23, 2026");
      expect(rows[0]?.textContent).toContain("2026-11-22 18:00");
      expect((rows[0]?.querySelector("button") as HTMLButtonElement).className).toContain("cursor-pointer");
      expect(rows[1]?.textContent).toContain("Morning stretch");
      expect(rows[1]?.textContent).toContain("beta");
      expect(rows[1]?.textContent).toContain("Nov 24, 2026");
      expect(rows[0]?.querySelector('a[href="/my/schedule/trashed_once"]')).not.toBeNull();
      expect(container.textContent).toContain("2 in trash");
    });
    await fresh();
    await named("names a long prompt by its first line in the row and the delete message", async () => {
      approved = false;
      installRoutes({ [trashUrl]: { body: payload([makeEntry({ whatToDo: "Hourly report\n\nstep one\nstep two" })]) } });
      const { container } = await mount();
      await waitFor(() => container.querySelector('[data-testid="trash-entry"]') !== null);
      const link = container.querySelector('[data-testid="trash-entry"] a');
      expect(link?.textContent).toBe("Hourly report");
      expect(link?.getAttribute("title")).toBe("Hourly report");
      await act(() => {
        [...container.querySelectorAll("button")].find((b) => b.textContent === "Delete permanently")?.click();
      });
      expect(confirmMessages).toEqual(['Permanently delete "Hourly report" from Trash? This cannot be undone.']);
    });
    await fresh();
    await named("shows an empty state when the trash API returns no entries", async () => {
      installRoutes({ [trashUrl]: { body: payload([]) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Trash is empty."));
      expect(container.querySelectorAll('[data-testid="trash-entry"]')).toHaveLength(0);
    });
  });

  it("shows a recovery banner and disables actions when writes are paused", async () => {
    installRoutes({
      [trashUrl]: { body: payload([makeEntry()], { state: "corrupt", writesPaused: true }) },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("writes are paused"));

    const banner = query(container, '[data-testid="trash-recovery"]');
    expect(banner?.getAttribute("role")).toBe("alert");
    for (const label of ["Restore", "Delete permanently", "Empty trash"]) {
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === label,
      ) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.className).toContain("disabled:cursor-not-allowed");
    }
    expect(fetchCalls).toHaveLength(1);
  });

  it("restores an entry and reloads the trash list", async () => {
    let stored = [makeEntry()];
    installRoutes({
      [trashUrl]: (init) => init?.method === "DELETE"
        ? { body: { success: true, data: { removed: stored.length } } }
        : { body: payload(stored) },
      [patchUrl]: { body: { success: true, data: stored[0] } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    await clickButton(container, "Restore");
    await waitFor(() => fetchCalls.filter((call) => call.url === trashUrl).length === 2);
    const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
    expect(patch?.body).toEqual({
      id: "trashed_once",
      expectedUpdatedAt: "2026-11-23T09:00:00.000Z",
      patch: { restore: true },
    });
    expect(container.textContent).toContain('Restored "Evening walk" to your schedule.');
  });

  it("a stale restore or permanent delete says so and reloads", async () => {
    await named("shows a conflict and reloads after a stale restore token", async () => {
      installRoutes({
        [trashUrl]: { body: payload([makeEntry()]) },
        [patchUrl]: { status: 409, body: { success: false, error: "conflict" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Restore");
      await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
      expect(fetchCalls.filter((call) => call.url === trashUrl)).toHaveLength(2);
      expect(container.textContent).toContain("review before restoring");
    });
    await fresh();
    await named("shows a conflict and reloads after a stale permanent-delete token", async () => {
      const permanentUrl = "/my/api/schedule?id=trashed_once&expectedUpdatedAt=2026-11-23T09%3A00%3A00.000Z&permanent=1";
      installRoutes({
        [trashUrl]: { body: payload([makeEntry()]) },
        [permanentUrl]: { status: 409, body: { success: false, error: "conflict" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Delete permanently");
      await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
      expect(fetchCalls.filter((call) => call.url === trashUrl)).toHaveLength(2);
    });
  });

  it("nothing is deleted for good before a confirmation that names it", async () => {
    await named("confirms and permanently deletes one entry", async () => {
      let stored = [makeEntry()];
      installRoutes({
        [trashUrl]: (init) => init?.method === "DELETE"
          ? { body: { success: true, data: { removed: stored.length } } }
          : { body: payload(stored) },
        [`/my/api/schedule?id=trashed_once&expectedUpdatedAt=2026-11-23T09%3A00%3A00.000Z&permanent=1`]: {
          body: { success: true, data: { removed: true, id: "trashed_once" } },
        },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Delete permanently");
      await waitFor(() => fetchCalls.some((call) => call.method === "DELETE" && call.url.includes("permanent=1")));
      expect(confirmMessages[0]).toContain("Evening walk");
      expect(confirmMessages[0]).toContain("cannot be undone");
    });
    await fresh();
    await named("asks for an irreversible count confirmation before emptying trash", async () => {
      let stored = [makeEntry(), makeEntry({ id: "trashed_two", whatToDo: "Morning stretch" })];
      installRoutes({
        [trashUrl]: (init) => {
          if (init?.method === "DELETE") {
            stored = [];
            return { body: { success: true, data: { removed: 2 } } };
          }
          return { body: payload(stored) };
        },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Morning stretch"));

      await clickButton(container, "Empty trash");
      await waitFor(() => (container.textContent ?? "").includes("Trash is empty."));
      expect(confirmMessages[0]).toContain("2 items");
      expect(confirmMessages[0]).toContain("cannot be undone");
      expect(fetchCalls.some((call) => call.url === trashUrl && call.method === "DELETE")).toBe(true);
    });
    await fresh();
    await named("does not mutate trash when an irreversible confirmation is declined", async () => {
      approved = false;
      installRoutes({ [trashUrl]: { body: payload([makeEntry()]) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Empty trash");
      expect(fetchCalls).toHaveLength(1);
      expect(confirmMessages).toHaveLength(1);
      await clickButton(container, "Delete permanently");
      expect(fetchCalls).toHaveLength(1);
      expect(confirmMessages).toHaveLength(2);
    });
    await fresh();
    await named("shows a styled confirm dialog with pointer cursors", async () => {
      installRoutes({ [trashUrl]: { body: payload([makeEntry()]) } });
      let result!: ReturnType<typeof render>;
      await act(() => {
        result = render(<ScheduleTrashApp navigate={() => {}} />);
      });
      lastRender = result;
      const container = result.container;
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Delete permanently");
      await waitFor(() => (container.textContent ?? "").includes("Permanently delete item?"));

      const dialogButtons = [...container.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[];
      expect(dialogButtons).toHaveLength(2);
      for (const button of dialogButtons) {
        expect(button.className).toContain("cursor-pointer");
      }

      await clickButton(container, "Cancel");
      await waitFor(() => !(container.textContent ?? "").includes("Permanently delete item?"));
      expect(fetchCalls.some((call) => call.method === "DELETE")).toBe(false);
    });
  });
});
