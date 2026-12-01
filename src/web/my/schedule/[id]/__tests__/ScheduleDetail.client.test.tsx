import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render, waitFor } from "reshow-unit";
import type { ScheduleEntry } from "../../../../../lib/schedule-store";
import { clickButton } from "../../__tests__/helpers";
import ScheduleDetail, {
  type ScheduleDetailPayload,
  type ScheduleRecovery,
} from "../ScheduleDetail.client";

function makeEntry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    id: "sched_detail",
    origin: "user",
    clientId: "local-detail",
    externalRef: null,
    project: "alpha",
    title: "Evening walk",
    notes: "Bring shoes",
    href: "/my/project/alpha",
    sessionId: "s1",
    sessionName: "alpha",
    timing: { kind: "once", cron: "0 18 22 11 *", timeZone: "UTC" },
    enabled: true,
    runnable: true,
    startsAt: "2026-11-22T18:00:00.000Z",
    endsOn: "2026-11-22",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-21T10:00:00.000Z",
    completions: {},
    deletedAt: null,
    ...overrides,
  };
}

function successPayload(
  entry: ScheduleEntry,
  recovery: ScheduleRecovery = { state: "ok", writesPaused: false },
): ScheduleDetailPayload {
  return { success: true, data: { entry, recovery } };
}

interface FetchCall {
  url: string;
  method?: string;
  body?: unknown;
}

let originalFetch: typeof fetch;
let fetchCalls: FetchCall[];
let navigated: string | null;
let confirmed: boolean;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = [];
  navigated = null;
  confirmed = true;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function installRoutes(
  routes: Record<string, (init?: RequestInit) => { status?: number; ok?: boolean; body: unknown } | { status?: number; ok?: boolean; body: unknown }>,
) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const route = routes[url];
    if (!route) throw new Error(`Unexpected fetch: ${url}`);
    const response = typeof route === "function" ? route(init) : route;
    return {
      ok: response.ok ?? (response.status ?? 200) < 400,
      status: response.status ?? 200,
      json: async () => response.body,
    };
  }) as unknown as typeof fetch;
}

const detailUrl = (id = "sched_detail") => `/my/api/schedule?id=${encodeURIComponent(id)}`;
const trashedDetailUrl = (id = "sched_detail") => `${detailUrl(id)}&includeTrashed=1`;
const deleteUrl = (entry: ScheduleEntry) =>
  `/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`;
const permanentUrl = (entry: ScheduleEntry) => `${deleteUrl(entry)}&permanent=1`;
const patchUrl = "/my/api/schedule";
const trashUrl = "/my/api/schedule?trash=1";

const mount = async (id = "sched_detail") => {
  let result: ReturnType<typeof render>;
  await act(() => {
    result = render(
      <ScheduleDetail
        id={id}
        navigate={(href) => { navigated = href; }}
        confirmDelete={() => confirmed}
      />,
    );
  });
  return result!;
};

describe("ScheduleDetail.client", () => {
  it("loads detail by id and renders domain-1 fields and session link", async () => {
    const entry = makeEntry();
    installRoutes({
      [detailUrl()]: { body: successPayload(entry) },
      [deleteUrl(entry)]: { body: { success: true } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    expect(fetchCalls[0]?.url).toBe(detailUrl());
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]');
    expect(nav?.textContent).toContain("Home");
    expect(nav?.textContent).toContain("Schedule");
    expect(nav?.textContent).toContain("Evening walk");

    const text = container.textContent ?? "";
    for (const label of [
      "Title", "Project", "Enabled", "Kind", "Time", "Date",
      "Weekdays", "Cadence", "Ends On", "Time Zone",
      "Created At", "Updated At", "Notes", "Session",
    ]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("alpha");
    expect(text).toContain("18:00");
    expect(text).toContain("2026-11-22");
    expect(text).toContain("Bring shoes");
    expect(text).toContain("2026-11-20T09:00:00.000Z");
    expect(container.querySelector('a[href="/my/session/s1"]')?.textContent).toBe("alpha");
  });

  it("shows a loading state before the detail response resolves", async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    globalThis.fetch = (async () => new Promise((resolve) => { resolveFetch = resolve; })) as unknown as typeof fetch;
    const { container } = await mount();
    expect(container.textContent).toContain("Loading schedule item…");

    await act(async () => {
      resolveFetch?.({
        ok: true,
        status: 200,
        json: async () => successPayload(makeEntry()),
      });
    });
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
  });

  it("shows not-found for a 404 detail response", async () => {
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashUrl]: { status: 404, body: { success: false, error: "not found" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Schedule item not found"));
    expect(container.querySelector('a[href="/my/schedule"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Move to trash");
  });

  it("shows a recovery banner and blocks delete when writes are paused", async () => {
    const entry = makeEntry();
    installRoutes({
      [detailUrl()]: {
        body: successPayload(entry, { state: "corrupt", writesPaused: true }),
      },
      [deleteUrl(entry)]: { body: { success: true } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    const banner = container.querySelector('[data-testid="schedule-detail-recovery"]');
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("writes are paused");
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.includes("Move to trash"),
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("confirms and deletes, then redirects to the schedule list", async () => {
    const entry = makeEntry();
    installRoutes({
      [detailUrl()]: { body: successPayload(entry) },
      [deleteUrl(entry)]: { body: { success: true, data: { removed: true, id: entry.id } } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    await clickButton(container, "Move to trash");
    await waitFor(() => navigated === "/my/schedule");
    expect(fetchCalls.some((call) => call.url === deleteUrl(entry) && call.method === "DELETE")).toBe(true);
  });

  it("reloads and shows a conflict on a stale delete token", async () => {
    const entry = makeEntry();
    let reads = 0;
    installRoutes({
      [detailUrl()]: () => {
        reads++;
        return {
          body: successPayload(
            reads === 1 ? entry : makeEntry({ title: "Updated walk", updatedAt: "2026-11-22T11:00:00.000Z" }),
          ),
        };
      },
      [deleteUrl(entry)]: { status: 409, body: { success: false, error: "conflict" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    await clickButton(container, "Move to trash");
    await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
    await waitFor(() => (container.textContent ?? "").includes("Updated walk"));

    expect(reads).toBe(2);
    expect(navigated).toBeNull();
    expect(fetchCalls.filter((call) => call.method === undefined).length).toBe(2);
  });

  it("toggles enabled state with a PATCH and updates the detail", async () => {
    const entry = makeEntry();
    const updated = makeEntry({ enabled: false, updatedAt: "2026-11-22T12:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { body: successPayload(entry) },
      [patchUrl]: { body: { success: true, data: updated } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    const getSwitch = () => container.querySelector('[data-testid="schedule-detail-enabled-switch"]') as HTMLButtonElement;
    expect(getSwitch().tagName).toBe("BUTTON");
    expect(getSwitch().getAttribute("role")).toBe("switch");
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");

    await act(() => { getSwitch().click(); });
    await waitFor(() => getSwitch().getAttribute("aria-checked") === "false");

    const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
    expect(patch?.body).toEqual({
      id: entry.id,
      expectedUpdatedAt: entry.updatedAt,
      patch: { enabled: false },
    });
    expect(fetchCalls.filter((call) => call.url === detailUrl())).toHaveLength(1);
  });

  it("reloads the detail after a toggle conflict", async () => {
    const entry = makeEntry();
    let reads = 0;
    installRoutes({
      [detailUrl()]: () => {
        reads++;
        return {
          body: successPayload(reads === 1 ? entry : makeEntry({ enabled: false, title: "Updated walk" })),
        };
      },
      [patchUrl]: { status: 409, body: { success: false, error: "conflict" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

    await act(() => {
      (container.querySelector('[data-testid="schedule-detail-enabled-switch"]') as HTMLButtonElement).click();
    });
    await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
    await waitFor(() => (container.textContent ?? "").includes("Updated walk"));

    expect(reads).toBe(2);
    expect(container.querySelector('[data-testid="schedule-detail-enabled-switch"]')?.getAttribute("aria-checked")).toBe("false");
  });

  it("loads a trashed item with includeTrashed=1 and shows its trash banner", async () => {
    const entry = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { body: successPayload(entry) },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    expect(fetchCalls[0]?.url).toBe(detailUrl());
    expect(fetchCalls[1]?.url).toBe(trashedDetailUrl());
    const banner = container.querySelector('[data-testid="schedule-detail-trash"]');
    expect(banner?.textContent).toContain("In Trash");
    expect(banner?.textContent).toContain("Nov 23, 2026");
    const text = container.textContent ?? "";
    expect(text).toContain("Restore");
    expect(text).toContain("Delete permanently");
    expect(text).not.toContain("Move to trash");
    expect(container.querySelector('[data-testid="schedule-detail-enabled-switch"]')).toBeNull();
    expect(container.querySelector('a[href="/my/schedule/trash"]')).not.toBeNull();
  });

  it("restores a trashed item and redirects to the now-active detail", async () => {
    const entry = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { body: successPayload(entry) },
      [patchUrl]: { body: { success: true, data: entry } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    await clickButton(container, "Restore");
    await waitFor(() => navigated === "/my/schedule/sched_detail");
    const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
    expect(patch?.body).toEqual({
      id: entry.id,
      expectedUpdatedAt: entry.updatedAt,
      patch: { restore: true },
    });
  });

  it("reloads the trashed detail after a restore conflict", async () => {
    const entry = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { body: successPayload(entry) },
      [patchUrl]: { status: 409, body: { success: false, error: "conflict" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    await clickButton(container, "Restore");
    await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
    await waitFor(() => (container.textContent ?? "").includes("review before restoring"));
    expect(fetchCalls.filter((call) => call.url === trashedDetailUrl() && call.method === undefined)).toHaveLength(2);
    expect(navigated).toBeNull();
  });

  it("permanently deletes a trashed item from detail and redirects to trash", async () => {
    const entry = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { body: successPayload(entry) },
      [permanentUrl(entry)]: { body: { success: true, data: { removed: true, id: entry.id } } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    await clickButton(container, "Delete permanently");
    await waitFor(() => navigated === "/my/schedule/trash");
    expect(fetchCalls.some((call) => call.url === permanentUrl(entry) && call.method === "DELETE")).toBe(true);
  });

  it("reloads the trashed detail after a permanent delete conflict", async () => {
    const entry = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
    installRoutes({
      [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl()]: { body: successPayload(entry) },
      [permanentUrl(entry)]: { status: 409, body: { success: false, error: "conflict" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    await clickButton(container, "Delete permanently");
    await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
    expect(fetchCalls.filter((call) => call.url === trashedDetailUrl() && call.method === undefined)).toHaveLength(2);
    expect(navigated).toBeNull();
  });

  it("resolves a legacy clientId link to the canonical trashed entry", async () => {
    const entry = makeEntry({
      id: "sched_canonical",
      clientId: "local-legacy",
      deletedAt: "2026-11-23T09:00:00.000Z",
    });
    installRoutes({
      [detailUrl("local-legacy")]: { status: 404, body: { success: false, error: "not found" } },
      [trashedDetailUrl("local-legacy")]: { status: 404, body: { success: false, error: "not found" } },
      [trashUrl]: {
        body: {
          success: true,
          data: { entries: [entry], count: 1, recovery: { state: "ok", writesPaused: false } },
        },
      },
      [trashedDetailUrl("sched_canonical")]: { body: successPayload(entry) },
      [permanentUrl(entry)]: { body: { success: true, data: { removed: true, id: entry.id } } },
    });
    const { container } = await mount("local-legacy");
    await waitFor(() => (container.textContent ?? "").includes("In Trash"));

    expect(fetchCalls.some((call) => call.url === trashUrl)).toBe(true);
    expect(fetchCalls.some((call) => call.url === trashedDetailUrl("sched_canonical"))).toBe(true);
    expect(container.querySelector('[data-testid="schedule-detail-trash"]')?.textContent).toContain("Nov 23, 2026");

    await clickButton(container, "Delete permanently");
    await waitFor(() => navigated === "/my/schedule/trash");
    expect(fetchCalls.some((call) => call.url === permanentUrl(entry) && call.method === "DELETE")).toBe(true);
  });
});
