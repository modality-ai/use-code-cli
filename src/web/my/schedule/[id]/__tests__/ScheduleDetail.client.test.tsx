import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import type { ScheduleEntry } from "../../../../../lib/stores/helper/schedule-entry";
import { notesHtml } from "../../../../../lib/web/md-html";
import { clickButton } from "../../__tests__/helpers";
import ScheduleDetail, {
  type ScheduleDetailPayload,
  type ScheduleRecovery,
} from "../ScheduleDetail.client";
import { installFakeSessionStorage, pinUrl } from "../../../../../lib/testing/fake-session-storage";
import * as wayBack from "../../../../../lib/web/return-point";
import { named } from "../../../../../lib/__tests__/named-cases";

function makeEntry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    id: "sched_detail",
    origin: "user",
    clientId: "local-detail",
    externalRef: null,
    project: "alpha",
    whatToDo: "Evening walk",
    notes: "Bring shoes",
    href: "/my/project/alpha",
    sessionIdOrName: "alpha",
    sessionId: null,
    timing: { kind: "once", cron: "0 18 22 11 *", timeZone: "UTC" },
    enabled: true,
    runnable: true,
    startsAt: "2026-11-22T18:00:00.000Z",
    endsOn: "2026-11-22",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-21T10:00:00.000Z",
    completions: {},
    dispatches: {},
    deletedAt: null,
    ...overrides,
  };
}

function successPayload(
  entry: ScheduleEntry,
  recovery: ScheduleRecovery = { state: "ok", writesPaused: false },
): ScheduleDetailPayload {
  return {
    success: true,
    data: { entry, notesHtml: notesHtml(entry.notes), recovery },
  };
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
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

function installRoutes(
  routes: Record<string, ((init?: RequestInit) => { status?: number; ok?: boolean; body: unknown }) | { status?: number; ok?: boolean; body: unknown }>,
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
const runUrl = "/my/api/schedule/run";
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

const setFieldValue = async (
  field: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) => {
  const EventCtor = (field.ownerDocument.defaultView as any)?.Event ?? Event;
  await act(() => {
    field.value = value;
    field.dispatchEvent(new EventCtor("input", { bubbles: true }));
  });
};

const saveForm = async (container: HTMLElement, formLabel: string) => {
  const form = container.querySelector(`form[aria-label="${formLabel}"]`) as HTMLFormElement | null;
  expect(form).not.toBeNull();
  const save = [...(form?.querySelectorAll("button") ?? [])].find(
    (node) => node.textContent?.trim() === "Save",
  ) as HTMLButtonElement | undefined;
  expect(save).not.toBeUndefined();
  await act(() => { save?.click(); });
};

/** INFO: Resets routes and state between two cases of one test; each case installs its own routes. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  fetchCalls = [];
  navigated = null;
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
      "What to do", "Project", "Enabled", "Kind", "Time", "Date",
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
    expect(container.querySelector('a[href="/my/session/alpha"]')?.textContent).toBe("alpha");
  });

  it("shows the cron as written and previews the runs still to come", async () => {
    await named("shows the verbatim cron expression for a once entry with the simple preview", async () => {
      const entry = makeEntry();
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      const rows = [...container.querySelectorAll("dl dt")];
      const cronDt = rows.find((dt) => dt.textContent === "Cron");
      expect(cronDt).not.toBeUndefined();
      const cronValue = cronDt?.nextElementSibling as HTMLElement | null;
      expect(cronValue?.querySelector('[data-testid="schedule-detail-cron-value"]')?.textContent).toBe("0 18 22 11 *");
      expect(cronValue?.querySelector(".font-code")?.textContent).toBe("0 18 22 11 *");

      const preview = container.querySelector('section[aria-label="Schedule preview"]');
      expect(preview).not.toBeNull();
      expect(preview?.textContent).toContain("Next runs");
      expect(preview?.textContent).toContain("Cron equivalent");
      expect(preview?.querySelector('[data-testid="crond-job"]')).toBeNull();
    });
    fresh();
    await named("does not preview next year's run for a once entry whose date has passed", async () => {
      const entry = makeEntry({ endsOn: "2020-11-22" });
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      const preview = container.querySelector('section[aria-label="Schedule preview"]');
      expect(preview?.querySelectorAll("li").length).toBe(1);
      expect(preview?.textContent).toContain("No upcoming run");
    });
    fresh();
    await named("shows the cron row, crond job, and routine day pills for a routine entry", async () => {
      const entry = makeEntry({
        timing: { kind: "routine", cron: "0 9 * * 1-5", timeZone: "UTC" },
        endsOn: null,
      });
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      const cronDt = [...container.querySelectorAll("dl dt")].find((dt) => dt.textContent === "Cron");
      expect(cronDt?.nextElementSibling?.querySelector('[data-testid="schedule-detail-cron-value"]')?.textContent)
        .toBe("0 9 * * 1-5");

      const preview = container.querySelector('section[aria-label="Schedule preview"]');
      const crond = preview?.querySelector('[data-testid="crond-job"]');
      expect(crond?.querySelector("code")?.textContent).toBe("0 9 * * 1-5");
      const routine = preview?.querySelector('[data-testid="routine-preview"]');
      expect(routine?.textContent).toContain("Next runs");
      expect(routine?.textContent).toContain("Enabled");
      expect(routine?.textContent).toContain("No end");
      const active = [...(routine?.querySelectorAll('[data-day][data-active="true"]') ?? [])].map(
        (pill) => pill.getAttribute("data-day"),
      );
      expect(active).toEqual(["1", "2", "3", "4", "5"]);
    });
  });

  it("says it is loading, then shows the item or that it was not found", async () => {
    await named("does not render the preview when the entry fails to load", async () => {
      installRoutes({
        [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
        [trashedDetailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Schedule item not found"));
      expect(container.querySelector('section[aria-label="Schedule preview"]')).toBeNull();
    });
    fresh();
    await named("shows a loading state before the detail response resolves", async () => {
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
    fresh();
    await named("shows not-found for a 404 detail response", async () => {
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
  });

  it("links the resolved session, else the entered name, and offers no edit for it", async () => {
    await named("links the resolved session id and exposes no edit control for it", async () => {
      const entry = makeEntry({ sessionId: "live-abc" });
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      const link = container.querySelector('a[href="/my/session/live-abc"]');
      expect(link?.textContent).toBe("live-abc");
      expect(container.querySelector('a[href="/my/session/alpha"]')).toBeNull();
      const editLabels = [...container.querySelectorAll("button")]
        .map((button) => button.getAttribute("aria-label"))
        .filter((label): label is string => Boolean(label))
        .sort();
      expect(editLabels).toEqual(["Edit cron", "Edit notes", "Edit what to do"]);
    });
    fresh();
    await named("falls back to the entered session name when no id is resolved", async () => {
      const entry = makeEntry({ sessionId: null, sessionIdOrName: "alpha" });
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      expect(container.querySelector('a[href="/my/session/alpha"]')?.textContent).toBe("alpha");
      expect(container.querySelector('button[aria-label="Edit session"]')).toBeNull();
    });
  });

  it("names a long prompt by its first line and folds the full text", async () => {
    const whatToDo = ["", "# Hourly report", ...Array.from({ length: 40 }, (_, i) => `step ${i}`)].join("\n");
    installRoutes({ [detailUrl()]: { body: successPayload(makeEntry({ whatToDo })) } });
    const { container } = await mount();
    await waitFor(() => container.querySelector("h1") !== null);

    expect(container.querySelector("h1")?.textContent).toBe("Hourly report");
    expect(container.querySelector("h1")?.getAttribute("title")).toBe("Hourly report");
    expect(container.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).not.toContain("step 1");

    const toggle = container.querySelector("dl button[aria-expanded]") as HTMLButtonElement;
    const text = toggle.previousElementSibling as HTMLElement;
    expect(toggle.textContent).toBe("Show all 42 lines");
    expect(text.textContent).toBe(whatToDo);
    expect(text.className).toContain("line-clamp-6");
    await act(() => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(text.className).not.toContain("line-clamp-6");
  });

  it("saves an edited text field with the concurrency token", async () => {
    await named("edits whatToDo and updates the heading, breadcrumb, and detail row", async () => {
      const entry = makeEntry();
      const updated = makeEntry({ whatToDo: "Morning walk", updatedAt: "2026-11-22T13:00:00.000Z" });
      installRoutes({
        [detailUrl()]: { body: successPayload(entry) },
        [patchUrl]: { body: { success: true, data: updated } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await act(() => {
        (container.querySelector('button[aria-label="Edit what to do"]') as HTMLButtonElement).click();
      });
      const input = container.querySelector("#schedule-detail-whatToDo") as HTMLTextAreaElement;
      expect(input.tagName).toBe("TEXTAREA");
      expect(input.getAttribute("rows")).toBe("1");
      expect(input.value).toBe("Evening walk");
      await setFieldValue(input, "Morning walk");
      await saveForm(container, "Edit what to do");

      await waitFor(() => (container.querySelector("h1")?.textContent ?? "") === "Morning walk");
      expect(container.querySelector("h1")?.getAttribute("title")).toBe("Morning walk");
      expect(container.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toContain("Morning walk");
      expect(container.textContent).toContain("Morning walk");
      expect(container.querySelector('form[aria-label="Edit what to do"]')).toBeNull();

      const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
      expect(patch?.body).toEqual({
        id: entry.id,
        expectedUpdatedAt: entry.updatedAt,
        patch: { whatToDo: "Morning walk" },
      });
    });
    fresh();
    await named("edits notes, clears an empty value to null, and keeps Notes as the last field", async () => {
      const entry = makeEntry();
      const updated = makeEntry({ notes: null, updatedAt: "2026-11-22T13:00:00.000Z" });
      installRoutes({
        [detailUrl()]: { body: successPayload(entry) },
        [patchUrl]: { body: { success: true, data: updated } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      const labels = [...container.querySelectorAll("dl dt")].map((dt) => dt.textContent);
      expect(labels[labels.length - 1]).toBe("Notes");
      const notesValue = container.querySelector('[data-testid="schedule-detail-notes-value"]') as HTMLElement;
      // INFO: mdHtml output ends with a newline after the closing block tag.
      expect(notesValue.textContent?.trim()).toBe("Bring shoes");
      expect(notesValue.className).toContain("whitespace-pre-wrap");
      expect(notesValue.className).toContain("[overflow-wrap:anywhere]");
      expect(notesValue.className).toContain("min-w-0");
      expect(container.querySelector('button[aria-label="Edit notes"]')?.previousElementSibling).toBe(notesValue);

      await act(() => {
        (container.querySelector('button[aria-label="Edit notes"]') as HTMLButtonElement).click();
      });
      const textarea = container.querySelector("#schedule-detail-notes") as HTMLTextAreaElement;
      expect(textarea.value).toBe("Bring shoes");
      await setFieldValue(textarea, "");
      await saveForm(container, "Edit notes");

      await waitFor(
        () => container.querySelector('[data-testid="schedule-detail-notes-value"]')?.textContent === "-",
      );
      const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
      expect(patch?.body).toEqual({
        id: entry.id,
        expectedUpdatedAt: entry.updatedAt,
        patch: { notes: null },
      });
    });
  });

  it("edits a routine's cron and refreshes the Cron row, Time, Weekdays, and preview", async () => {
    const entry = makeEntry({ timing: { kind: "routine", cron: "0 9 * * *", timeZone: "UTC" }, endsOn: null });
    const updated = makeEntry({
      timing: { kind: "routine", cron: "30 7 * * 1-5", timeZone: "UTC" },
      endsOn: null,
      updatedAt: "2026-11-22T13:00:00.000Z",
    });
    installRoutes({
      [detailUrl()]: { body: successPayload(entry) },
      [patchUrl]: { body: { success: true, data: updated, notesHtml: notesHtml(updated.notes) } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
    const row = (label: string) =>
      [...container.querySelectorAll("dl dt")].find((dt) => dt.textContent === label)?.nextElementSibling;

    const edit = row("Cron")?.querySelector('button[aria-label="Edit cron"]') as HTMLButtonElement;
    expect(edit.textContent).toBe("Edit");
    await act(() => { edit.click(); });
    const input = container.querySelector("#schedule-detail-cron") as HTMLInputElement;
    expect([input.tagName, input.value]).toEqual(["INPUT", "0 9 * * *"]);
    await setFieldValue(input, "  30 7 * * 1-5  ");
    await saveForm(container, "Edit cron");

    await waitFor(() => container.querySelector('form[aria-label="Edit cron"]') === null);
    expect(row("Cron")?.querySelector('[data-testid="schedule-detail-cron-value"]')?.textContent).toBe("30 7 * * 1-5");
    expect(row("Time")?.textContent).toBe("07:30");
    expect(row("Weekdays")?.textContent).toBe("Monday, Tuesday, Wednesday, Thursday, Friday");
    const preview = container.querySelector('section[aria-label="Schedule preview"]');
    expect(preview?.querySelector('[data-testid="crond-job"] code')?.textContent).toBe("30 7 * * 1-5");

    const patch = fetchCalls.find((call) => call.url === patchUrl && call.method === "PATCH");
    expect(patch?.body).toEqual({
      id: entry.id,
      expectedUpdatedAt: entry.updatedAt,
      patch: { cron: "30 7 * * 1-5" },
    });
  });

  it("updates the preview live while typing a cron, with no PATCH until Save", async () => {
    const entry = makeEntry({ timing: { kind: "routine", cron: "0 9 * * *", timeZone: "UTC" }, endsOn: null });
    installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
    const preview = () => container.querySelector('section[aria-label="Schedule preview"]');
    const expression = () => preview()?.querySelector('[data-testid="crond-job"] code')?.textContent;
    expect(expression()).toBe("0 9 * * *");

    await act(() => {
      (container.querySelector('button[aria-label="Edit cron"]') as HTMLButtonElement).click();
    });
    const input = container.querySelector("#schedule-detail-cron") as HTMLInputElement;
    await setFieldValue(input, "30 6 * * 1-5");
    expect(expression()).toBe("30 6 * * 1-5");
    expect(preview()?.textContent).toContain("At 06:30, Monday to Friday");
    const active = [...(preview()?.querySelectorAll('[data-day][data-active="true"]') ?? [])].map(
      (pill) => pill.getAttribute("data-day"),
    );
    expect(active).toEqual(["1", "2", "3", "4", "5"]);

    // INFO: An invalid draft renders without crashing and still sends nothing.
    await setFieldValue(input, "every morning");
    expect(expression()).toBe("every morning");
    expect(container.querySelector('[data-testid="schedule-detail"]')).not.toBeNull();

    // INFO: Cancel drops the draft, so the preview returns to the saved cron.
    await clickButton(container, "Cancel");
    expect(expression()).toBe("0 9 * * *");
    expect(fetchCalls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("a refused cron, here or by the server, keeps the form open with the reason", async () => {
    await named("refuses an invalid cron with an inline error and sends no PATCH", async () => {
      const entry = makeEntry({ timing: { kind: "routine", cron: "0 9 * * *", timeZone: "UTC" }, endsOn: null });
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await act(() => {
        (container.querySelector('button[aria-label="Edit cron"]') as HTMLButtonElement).click();
      });
      await setFieldValue(container.querySelector("#schedule-detail-cron") as HTMLInputElement, "every morning");
      await saveForm(container, "Edit cron");

      expect(container.querySelector('[role="alert"]')?.textContent).toContain("valid 5-field cron");
      expect(container.querySelector('form[aria-label="Edit cron"]')).not.toBeNull();
      expect(fetchCalls.some((call) => call.method === "PATCH")).toBe(false);
    });
    fresh();
    await named("shows the server error when a once entry's cron change is refused", async () => {
      const entry = makeEntry();
      installRoutes({
        [detailUrl()]: { body: successPayload(entry) },
        [patchUrl]: {
          status: 400,
          body: { success: false, error: "a one-time item's cron must keep its date (only the time can change)" },
        },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await act(() => {
        (container.querySelector('button[aria-label="Edit cron"]') as HTMLButtonElement).click();
      });
      await setFieldValue(container.querySelector("#schedule-detail-cron") as HTMLInputElement, "0 18 * * *");
      await saveForm(container, "Edit cron");

      await waitFor(() => (container.querySelector('[role="alert"]')?.textContent ?? "").includes("must keep its date"));
      expect(container.querySelector('form[aria-label="Edit cron"]')).not.toBeNull();
    });
  });

  it("paused writes or a trashed item take the edit, trash and test actions away", async () => {
    await named("keeps Cron read-only when the entry is trashed or writes are paused", async () => {
      const paused = makeEntry();
      installRoutes({ [detailUrl()]: { body: successPayload(paused, { state: "corrupt", writesPaused: true }) } });
      const first = await mount();
      await waitFor(() => (first.container.textContent ?? "").includes("Evening walk"));
      expect(first.container.querySelector('[data-testid="schedule-detail-cron-value"]')?.textContent).toBe("0 18 22 11 *");
      expect(first.container.querySelector('button[aria-label="Edit cron"]')).toBeNull();
      cleanIt({ withoutJsdom: true });

      const trashed = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
      installRoutes({
        [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
        [trashedDetailUrl()]: { body: successPayload(trashed) },
      });
      const second = await mount();
      await waitFor(() => (second.container.textContent ?? "").includes("In Trash"));
      expect(second.container.querySelector('[data-testid="schedule-detail-cron-value"]')?.textContent).toBe("0 18 22 11 *");
      expect(second.container.querySelector('button[aria-label="Edit cron"]')).toBeNull();
    });
    fresh();
    await named("shows a recovery banner and blocks delete when writes are paused", async () => {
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
      const testButton = [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Test",
      ) as HTMLButtonElement;
      expect(testButton.disabled).toBe(true);
    });
  });

  it("renders notes as markdown with the wrapping classes", async () => {
    const notes = "# heading\n\n**bold**\n\n- one\n- two\n\nUse `code` and [link](https://example.com)";
    const entry = makeEntry({ notes });
    installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("bold"));

    const notesValue = container.querySelector('[data-testid="schedule-detail-notes-value"]') as HTMLElement;
    expect(notesValue.querySelector("h1")?.textContent).toBe("heading");
    expect(notesValue.firstElementChild?.className).toContain("[&_h1]:text-lg");
    expect(notesValue.querySelector("strong")?.textContent).toBe("bold");
    expect([...notesValue.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two"]);
    expect(notesValue.querySelector("code")?.textContent).toBe("code");
    expect(notesValue.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(notesValue.className).toContain("whitespace-pre-wrap");
    expect(notesValue.className).toContain("[overflow-wrap:anywhere]");
    expect(container.querySelector('button[aria-label="Edit notes"]')?.previousElementSibling).toBe(notesValue);
  });

  it("a stale save, delete or toggle says so and reloads the latest, without leaving", async () => {
    await named("reloads the latest detail after a save conflict", async () => {
      const entry = makeEntry();
      let reads = 0;
      installRoutes({
        [detailUrl()]: () => {
          reads++;
          return {
            body: successPayload(
              reads === 1 ? entry : makeEntry({ whatToDo: "Updated walk", updatedAt: "2026-11-22T14:00:00.000Z" }),
            ),
          };
        },
        [patchUrl]: { status: 409, body: { success: false, error: "conflict" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await act(() => {
        (container.querySelector('button[aria-label="Edit what to do"]') as HTMLButtonElement).click();
      });
      const input = container.querySelector("#schedule-detail-whatToDo") as HTMLInputElement;
      await setFieldValue(input, "Evening walk edited");
      await saveForm(container, "Edit what to do");

      await waitFor(() => (container.textContent ?? "").includes("changed on the server"));
      await waitFor(() => (container.textContent ?? "").includes("Updated walk"));
      expect(reads).toBe(2);
      expect(container.querySelector('form[aria-label="Edit what to do"]')).toBeNull();
    });
    fresh();
    await named("reloads and shows a conflict on a stale delete token", async () => {
      const entry = makeEntry();
      let reads = 0;
      installRoutes({
        [detailUrl()]: () => {
          reads++;
          return {
            body: successPayload(
              reads === 1 ? entry : makeEntry({ whatToDo: "Updated walk", updatedAt: "2026-11-22T11:00:00.000Z" }),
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
    fresh();
    await named("reloads the detail after a toggle conflict", async () => {
      const entry = makeEntry();
      let reads = 0;
      installRoutes({
        [detailUrl()]: () => {
          reads++;
          return {
            body: successPayload(reads === 1 ? entry : makeEntry({ enabled: false, whatToDo: "Updated walk" })),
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
  });

  it("Test sends one dispatch, is disabled meanwhile, and reports how it went", async () => {
    await named("posts a test dispatch, shows a notice, and reloads the detail", async () => {
      const entry = makeEntry();
      const resolved = makeEntry({ sessionId: "live-test", updatedAt: "2026-11-22T13:00:00.000Z" });
      let reads = 0;
      installRoutes({
        [detailUrl()]: () => {
          reads++;
          return { body: successPayload(reads === 1 ? entry : resolved) };
        },
        [runUrl]: {
          body: { success: true, data: { status: "dispatched", sessionId: "live-test", msgId: "msg-1" } },
        },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Test");

      await waitFor(() => (container.textContent ?? "").includes("Test dispatch sent."));
      const run = fetchCalls.find((call) => call.url === runUrl);
      expect(run?.method).toBe("POST");
      expect(run?.body).toEqual({ id: entry.id });
      await waitFor(() => container.querySelector('a[href="/my/session/live-test"]') !== null);
      expect(reads).toBe(2);
      const labels = [...container.querySelectorAll("button")].map((button) => button.textContent?.trim());
      expect(labels).toContain("Test");
    });
    fresh();
    await named("surfaces the API error when a test dispatch fails", async () => {
      const entry = makeEntry();
      installRoutes({
        [detailUrl()]: { body: successPayload(entry) },
        [runUrl]: { status: 500, body: { success: false, error: "Manual dispatch failed" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      await clickButton(container, "Test");

      await waitFor(() => (container.textContent ?? "").includes("Manual dispatch failed"));
      expect(container.textContent).not.toContain("Test dispatch sent.");
    });
    fresh();
    await named("disables the Test button while the request is in flight", async () => {
      const entry = makeEntry();
      installRoutes({ [detailUrl()]: { body: successPayload(entry) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));

      let resolveRun: ((response: unknown) => void) | undefined;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        fetchCalls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        if (url !== runUrl) {
          return { ok: true, status: 200, json: async () => successPayload(entry) };
        }
        return new Promise((resolve) => { resolveRun = resolve; });
      }) as unknown as typeof fetch;

      const testButton = [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Test",
      ) as HTMLButtonElement;
      await act(() => { testButton.click(); });

      const busyButton = [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Testing…",
      ) as HTMLButtonElement;
      expect(busyButton).not.toBeUndefined();
      expect(busyButton.disabled).toBe(true);
      expect([...container.querySelectorAll("button")]
        .find((node) => node.textContent?.trim() === "Move to trash")?.hasAttribute("disabled")).toBe(true);

      await act(async () => {
        resolveRun?.({ ok: true, status: 200, json: async () => ({ success: true, data: null }) });
      });
      await waitFor(() => (container.textContent ?? "").includes("Test dispatch sent."));
      expect([...container.querySelectorAll("button")].map((button) => button.textContent?.trim())).toContain("Test");
    });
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

  it("a declined confirmation deletes nothing, active or trashed", async () => {
    for (const [name, deletedAt, label] of [
      ["move to trash", null, "Move to trash"],
      ["delete permanently", "2026-11-23T09:00:00.000Z", "Delete permanently"],
    ] as const) await named(name, async () => {
      fresh();
      confirmed = false;
      const entry = makeEntry({ deletedAt });
      installRoutes({
        [detailUrl()]: { body: successPayload(entry) },
        [deleteUrl(entry)]: { body: { success: true } },
        [permanentUrl(entry)]: { body: { success: true } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
      await clickButton(container, label);
      expect(fetchCalls.some((call) => call.method === "DELETE")).toBe(false);
      expect(navigated).toBeNull();
    });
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
    expect(container.querySelector('a[href="/my/trash"]')).not.toBeNull();
    const labels = [...container.querySelectorAll("button")].map((button) => button.textContent?.trim());
    expect(labels).not.toContain("Test");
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

  it("a stale restore or permanent delete reloads the trashed item, without leaving", async () => {
    await named("reloads the trashed detail after a restore conflict", async () => {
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
    fresh();
    await named("reloads the trashed detail after a permanent delete conflict", async () => {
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
    await waitFor(() => navigated === "/my/trash");
    expect(fetchCalls.some((call) => call.url === permanentUrl(entry) && call.method === "DELETE")).toBe(true);
  });

});

describe("way back (Phase 20)", () => {
  let fake: ReturnType<typeof installFakeSessionStorage>;
  let unpin: () => void = () => {};
  beforeEach(() => {
    fake = installFakeSessionStorage();
    unpin = pinUrl("http://localhost/my/schedule/sched_detail");
    wayBack.resetReturnPointForTests();
  });
  afterEach(() => {
    fake.restore();
    unpin();
    wayBack.resetReturnPointForTests();
  });

  it("passes returnFor (its own key) and registers the human label 'Evening walk'", async () => {
    installRoutes({ [detailUrl()]: { body: successPayload(makeEntry()) } });
    const here = wayBack.herePath("/x");
    expect(here).toBe("/my/schedule/sched_detail");
    wayBack.recordNavigation("/my/schedule", here);
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Evening walk"));
    await act(() => {}, 10);
    const origin = container.querySelector("[data-crumb-origin]");
    expect(origin?.getAttribute("href")).toBe("/my/schedule");
    expect(origin?.querySelector("[data-crumb-marker]")).not.toBeNull();
    // INFO: A page left from here offers its human label, never a raw path.
    wayBack.recordNavigation(here, "/my/elsewhere");
    const rec = wayBack.originOf("/my/elsewhere");
    expect(rec?.label).toBe('Evening walk');
    expect(rec?.label).not.toContain("/");
  });
});

describe("no hand-made back links: the breadcrumb is the way out (Phase 20 B4f)", () => {
  const backLinks = (c: Element) =>
    [...c.querySelectorAll("a")].filter((a) => !a.closest("nav") && /back to/i.test(a.textContent ?? ""));

  it("every state has its crumb and no 'Back to' link", async () => {
    await named("not-found card: no 'Back to Schedule'", async () => {
      installRoutes({
        [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
        [trashedDetailUrl()]: { status: 404, body: { success: false, error: "not found" } },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Schedule item not found"));
      expect(backLinks(container)).toHaveLength(0);
      expect(container.querySelector('nav[aria-label="Breadcrumb"] a[href="/my/schedule"]')).not.toBeNull();
    });
    fresh();
    await named("active item action row: no 'Back to Schedule'; the Schedule crumb stays", async () => {
      installRoutes({ [detailUrl()]: { body: successPayload(makeEntry()) } });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Move to trash"));
      expect(backLinks(container)).toHaveLength(0);
      expect(container.querySelector('nav[aria-label="Breadcrumb"] a[href="/my/schedule"]')).not.toBeNull();
    });
    fresh();
    await named("trashed item action row: no 'Back to Trash'; the Trash crumb stays", async () => {
      const trashed = makeEntry({ deletedAt: "2026-11-23T09:00:00.000Z" });
      installRoutes({
        [detailUrl()]: { status: 404, body: { success: false, error: "not found" } },
        [trashedDetailUrl()]: { body: successPayload(trashed) },
      });
      const { container } = await mount();
      await waitFor(() => (container.textContent ?? "").includes("Delete permanently"));
      expect(backLinks(container)).toHaveLength(0);
      expect(container.querySelector('nav[aria-label="Breadcrumb"] a[href="/my/trash"]')).not.toBeNull();
    });
  });
});
