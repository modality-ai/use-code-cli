import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render, waitFor } from "reshow-unit";
import ScheduleApp from "../ScheduleApp.client";
import type { ScheduleData } from "../schedule-model";
import { clearScheduleStorage, query, setFieldValue } from "./helpers";
import { isolateDom } from "../../../../lib/testing/isolate-dom";

const schedule = {
  date: "2026-11-22",
  countToday: 2,
  items: [
    {
      id: "routine-1",
      sessionIdOrName: "alpha",
      whatToDo: "Morning stretch",
      time: "08:00",
      kind: "routine" as const,
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      completed: false as const,
      href: "/my/session/alpha",
    },
    {
      id: "once-1",
      sessionIdOrName: "alpha",
      whatToDo: "Call the landlord",
      time: "10:00",
      kind: "once" as const,
      cadence: "Today only",
      days: [0],
      completed: false as const,
      href: "/my/session/alpha",
    },
  ],
  routines: [
    {
      id: "routine-1",
      sessionIdOrName: "alpha",
      whatToDo: "Morning stretch",
      time: "08:00",
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      href: "/my/session/alpha",
    },
  ],
};

// fetch, matchMedia and location are snapshotted and restored per case. The
// query string is this file's subject (the app writes ?date= / ?view=), so
// location is restored but not watched for leaks - otherwise every case that
// asserts the URL would have to call dom.allowLeak("location"). fetch is.
const dom = isolateDom({ url: "http://localhost/my/schedule", guard: ["fetch", "matchMedia"] });

beforeEach(() => {
  dom.setFetch((async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: schedule }),
  })) as unknown as typeof fetch);
  clearScheduleStorage();
});

afterEach(() => {
  cleanup();
  clearScheduleStorage();
});

const mount = async (initial: ScheduleData = schedule) => {
  let result: ReturnType<typeof render>;
  await act(() => { result = render(<ScheduleApp initial={initial} />); });
  return result!;
};

const waitForText = async (container: HTMLElement, text: string) => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if ((container.textContent ?? "").includes(text)) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error(`Expected rendered text: ${text}`);
};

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

let fetchCalls: FetchCall[] = [];

const installRouter = (
  routes: Record<string, RouteResponse | ((init?: RequestInit) => RouteResponse)>,
) => {
  fetchCalls = [];
  dom.setFetch((async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ url, method: init?.method, body });
    const route = routes[url] ?? routes[url.split("?")[0] ?? url];
    if (!route) throw new Error(`Unexpected fetch: ${url}`);
    const response = typeof route === "function" ? route(init) : route;
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      json: async () => response.body,
    };
  }) as unknown as unknown as typeof fetch);
};

const projectionRoutes = {
  "/my/api/loops": {
    body: {
      success: true,
      data: {
        date: schedule.date,
        loops: [{
          id: "claude:cron:alpha:j1", source: "loop", readOnly: true, sessionIdOrName: "alpha", title: "Loop job", time: "09:00", cron: "0 9 * * *",
          cadence: "Daily", days: [0], href: "/my/session/alpha",
        }],
      },
    },
  },
  "/my/api/monitors": {
    body: {
      success: true,
      data: {
        date: schedule.date,
        monitors: [{
          id: "claude:monitor:alpha:m1", source: "monitor", readOnly: true, sessionIdOrName: "alpha", title: "Watch build", time: "09:30", href: "/my/session/alpha",
        }],
      },
    },
  },
};

const tokenSchedule = {
  ...schedule,
  items: schedule.items.map((item) => ({ ...item, updatedAt: "v1" })),
} as ScheduleData;

const allEntries = [
  {
    id: "once-2",
    whatToDo: "Renew passport",
    href: "/my/session/alpha",
    enabled: true,
    endsOn: "2026-12-01",
    timing: { kind: "once" as const, cron: "0 9 1 12 *", timeZone: "UTC" },
    updatedAt: "v1",
  },
  {
    id: "routine-2",
    whatToDo: "Weekly review",
    href: "/my/session/alpha",
    enabled: false,
    endsOn: null,
    timing: { kind: "routine" as const, cron: "0 17 * * 5", timeZone: "UTC" },
    updatedAt: "v1",
  },
  {
    id: "once-1",
    whatToDo: "Call the landlord",
    href: "/my/session/alpha",
    enabled: true,
    endsOn: "2026-11-22",
    timing: { kind: "once" as const, cron: "0 10 22 11 *", timeZone: "UTC" },
    updatedAt: "v1",
  },
];

const allPayload = {
  success: true,
  data: { entries: allEntries, count: allEntries.length, recovery: { state: "ok", writesPaused: false } },
};

describe("schedule add affordance", () => {
  it("links the FAB to the project picker with explicit two-step wording", async () => {
    const result = await mount();
    const container = result.container as HTMLElement;
    const add = container.querySelector('[data-testid="schedule-add"]') as HTMLAnchorElement;
    expect(add).not.toBeNull();
    expect(add.tagName).toBe("A");
    expect(add.getAttribute("href")).toBe("/my/projects?from=schedule-add");
    expect(add.getAttribute("aria-label")).toBe("Add schedule item — choose a project");
    expect(add.getAttribute("title")).toBe("Add schedule item — choose a project");
    expect(add.querySelector("svg")).not.toBeNull();
    expect(add.className).toContain("md:h-11");
    expect(container.querySelector('[data-testid="schedule-create-trigger"]')).toBeNull();
    expect(query(container, '[role="dialog"]')).toBeNull();
  });
});

describe("ScheduleApp", () => {
  it("renders the header, tabs, today cards, and routines", async () => {
    const { container } = await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("Sunday, 22 Nov");
    expect(text).toContain("Schedule");
    expect(text).toContain("2 scheduled");
    expect(text).toContain("All");
    expect(text).toContain("Once");
    expect(text).toContain("Routines");
    expect(text).toContain("Today");
    expect(text).toContain("Morning stretch");
    expect(text).toContain("Call the landlord");
    expect(text).toContain("Your routines");
    expect(text).toContain("Manage");
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
  });

  it("initializes from a valid date query", async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (url: string) => void } }).happyDOM;
    happy?.setURL?.("http://localhost/my/schedule?date=2026-12-05");
    installRouter({
      "/my/api/schedule": { body: { success: true, data: { ...schedule, date: "2026-12-05" } } },
      ...projectionRoutes,
    });
    const { container } = await mount();
    const picker = query(container, '[data-testid="schedule-date-picker"]') as HTMLInputElement;
    expect(picker.value).toBe("2026-12-05");
    expect(fetchCalls[0]?.url).toBe("/my/api/schedule?date=2026-12-05");
  });

  it("loads the date chosen in the picker and syncs the URL", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?date=2026-12-05": {
        body: { success: true, data: { ...schedule, date: "2026-12-05" } },
      },
      ...projectionRoutes,
    });
    const { container } = await mount();
    const picker = query(container, '[data-testid="schedule-date-picker"]') as HTMLInputElement;
    expect(picker).not.toBeNull();
    expect(picker.getAttribute("aria-label")).toBe("Choose schedule date");
    expect(picker.value).toBe("2026-11-22");

    await act(() => { setFieldValue(picker, "2026-12-05"); });

    await waitForText(container, "Saturday, 5 Dec");
    expect(fetchCalls.some((call) => call.url === "/my/api/schedule?date=2026-12-05")).toBe(true);
    expect(window.location.search).toBe("?date=2026-12-05");
  });

  it("selects a date from the This week sidebar", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?date=2026-11-25": {
        body: { success: true, data: { ...schedule, date: "2026-11-25" } },
      },
      ...projectionRoutes,
    });
    const { container } = await mount();
    const day = query(container, '[data-testid="week-day-2026-11-25"]') as HTMLButtonElement;
    expect(day).not.toBeNull();
    expect(day.tagName).toBe("BUTTON");
    expect(day.getAttribute("aria-label")).toBe("Show schedule for Wednesday, 25 November");

    await act(() => { day.click(); });

    await waitForText(container, "Wednesday, 25 Nov");
    expect(fetchCalls.some((call) => call.url === "/my/api/schedule?date=2026-11-25")).toBe(true);
    const selected = query(container, '[data-testid="week-day-2026-11-25"]');
    expect(selected?.getAttribute("aria-current")).toBe("date");
    expect((query(container, '[data-testid="schedule-date-picker"]') as HTMLInputElement).value)
      .toBe("2026-11-25");
  });

  it("initializes in All view from ?view=all without a day fetch", async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (url: string) => void } }).happyDOM;
    happy?.setURL?.("http://localhost/my/schedule?view=all");
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?all=1": { body: allPayload },
      ...projectionRoutes,
    });
    const { container } = await mount();

    await waitForText(container, "Renew passport");
    expect(query(container, '[data-testid="schedule-all-list"]')).not.toBeNull();
    expect(fetchCalls.some((call) => call.url === "/my/api/schedule?all=1")).toBe(true);
    expect(fetchCalls.some((call) => call.url.startsWith("/my/api/schedule?date="))).toBe(false);
  });

  it("switches to All, fetches every entry, and renders it read-only", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?all=1": { body: allPayload },
      ...projectionRoutes,
    });
    const { container } = await mount();
    const allButton = query(container, '[data-testid="schedule-view-all"]') as HTMLButtonElement;
    expect(allButton).not.toBeNull();
    expect(allButton.getAttribute("aria-pressed")).toBe("false");

    await act(() => { allButton.click(); });

    await waitForText(container, "Renew passport");
    expect(fetchCalls.some((call) => call.url === "/my/api/schedule?all=1")).toBe(true);
    expect(window.location.search).toBe("?view=all");
    expect(allButton.getAttribute("aria-pressed")).toBe("true");
    expect(query(container, '[data-testid="schedule-all-list"]')).not.toBeNull();

    const text = container.textContent ?? "";
    expect(text).toContain("Call the landlord");
    expect(text).toContain("Renew passport");
    expect(text).toContain("Weekly review");
    expect(text).toContain("Ends Nov 22");
    expect(text).toContain("Ends Dec 1");
    expect(text).toContain("Disabled");

    const links = [...container.querySelectorAll('[data-testid="schedule-all-entry"] a')]
      .map((node) => node.getAttribute("href"));
    expect(links).toEqual([
      "/my/schedule/once-1",
      "/my/schedule/once-2",
      "/my/schedule/routine-2",
    ]);

    expect(container.querySelector('[aria-label^="Mark complete"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Mark incomplete"]')).toBeNull();
    expect(query(container, '[data-testid="schedule-date-picker"]')).toBeNull();
    expect(query(container, '[data-testid^="week-day-"]')).toBeNull();

    const onceTab = [...container.querySelectorAll('[role="tab"]')]
      .find((node) => node.textContent === "Once") as HTMLButtonElement;
    await act(() => { onceTab.click(); });
    expect(container.textContent).not.toContain("Weekly review");
    expect(container.textContent).toContain("Renew passport");
  });

  it("returns to Day from All and keeps the selected date", async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (url: string) => void } }).happyDOM;
    happy?.setURL?.("http://localhost/my/schedule?date=2026-11-22");
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?all=1": { body: allPayload },
      ...projectionRoutes,
    });
    const { container } = await mount();

    await act(() => {
      (query(container, '[data-testid="schedule-view-all"]') as HTMLButtonElement).click();
    });
    await waitForText(container, "Renew passport");
    expect(window.location.search).toBe("?date=2026-11-22&view=all");

    await act(() => {
      (query(container, '[data-testid="schedule-view-day"]') as HTMLButtonElement).click();
    });
    await waitForText(container, "Morning stretch");

    expect(window.location.search).toBe("?date=2026-11-22");
    expect(query(container, '[data-testid="schedule-all-list"]')).toBeNull();
    expect((query(container, '[data-testid="schedule-date-picker"]') as HTMLInputElement).value)
      .toBe("2026-11-22");
    expect(container.querySelector('[aria-label^="Mark complete"]')).not.toBeNull();
  });

  it("renders a keyboard-accessible Home breadcrumb with the Schedule heading", async () => {
    const { container } = await mount();
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    expect(nav).not.toBeNull();
    const home = [...nav.querySelectorAll('a[href="/"]')].find(
      (node) => node.textContent === "Home",
    ) as HTMLAnchorElement;
    expect(home).not.toBeNull();
    expect(home.tagName).toBe("A");
    expect(home.getAttribute("href")).toBe("/");
    expect(home.textContent).toBe("Home");
    expect(home.className).toContain("text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus");
    const separator = [...nav.querySelectorAll('span[aria-hidden="true"]')].find(
      (node) => node.textContent === "/",
    ) as HTMLElement;
    expect(separator).not.toBeNull();
    const h1 = nav.querySelector("h1") as HTMLElement;
    expect(h1).not.toBeNull();
    expect(h1.textContent).toBe("Schedule");
    expect(h1.className).toContain("text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary");
    expect(nav.querySelectorAll('span[aria-hidden="true"]').length).toBe(1);
    expect(nav.lastElementChild?.getAttribute("aria-live")).toBe("polite");
  });

  it("toggles a completion circle locally", async () => {
    const { container } = await mount();
    const button = query(container, 'button[aria-label^="Mark complete"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");
    await act(() => { button.click(); });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it("filters the today list by tab", async () => {
    const { container } = await mount();
    const onceTab = [...container.querySelectorAll('[role="tab"]')].find((node) => node.textContent === "Once") as HTMLButtonElement;
    expect(onceTab).not.toBeNull();
    await act(() => { onceTab.click(); });
    const panelText = query(container, '[role="tabpanel"]')?.textContent ?? "";
    expect(panelText).toContain("Call the landlord");
    expect(panelText).not.toContain("Morning stretch");
  });

  it("ignores stale local schedule keys and renders only server data", async () => {
    window.localStorage.setItem("schedule:local-adds", JSON.stringify([{
      id: "local-stale",
      title: "Stale local item",
      kind: "once",
      project: "alpha",
      targetDate: schedule.date,
      item: {
        id: "local-stale",
        sessionIdOrName: "alpha",
        title: "Stale local item",
        time: "09:30",
        kind: "once",
        cadence: "Today only",
        days: [0],
        completed: false,
        href: "/my/project/alpha",
        project: "alpha",
      },
    }]));
    const { container } = await mount();
    const text = container.textContent ?? "";
    expect(text).not.toContain("Stale local item");
    expect(text).toContain("Call the landlord");
  });

  it("shows a server error and no local fallback when the schedule request fails", async () => {
    window.localStorage.setItem("schedule:local-adds", JSON.stringify([{
      id: "local-offline",
      title: "Offline item",
      kind: "once",
      project: "alpha",
      targetDate: schedule.date,
      item: {
        id: "local-offline",
        sessionIdOrName: "alpha",
        title: "Offline item",
        time: "09:30",
        kind: "once",
        cadence: "Today only",
        days: [0],
        completed: false,
        href: "/my/project/alpha",
        project: "alpha",
      },
    }]));
    dom.setFetch((async () => ({
      ok: false,
      status: 500,
      json: async () => ({ success: false }),
    })) as unknown as typeof fetch);

    const { container } = await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("Could not load the schedule");
    expect(text).not.toContain("Offline item");
  });

  it("renders Claude loops and monitors as separate read-only sections", async () => {
    dom.setFetch((async (input: unknown) => {
      const url = String(input);
      if (url === "/my/api/loops") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              date: schedule.date,
              loops: [{
                id: "claude:cron:alpha:j1", source: "loop", readOnly: true, sessionIdOrName: "alpha", title: "Loop job", time: "09:00", cron: "0 9 * * *",
                cadence: "Daily", days: [0], href: "/my/session/alpha",
              }],
            },
          }),
        };
      }
      if (url === "/my/api/monitors") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              date: schedule.date,
              monitors: [{
                id: "claude:monitor:alpha:m1", source: "monitor", readOnly: true, sessionIdOrName: "alpha", title: "Watch build", time: "09:30", href: "/my/session/alpha",
              }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: schedule }) };
    }) as unknown as unknown as typeof fetch);

    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Loop job"));
    const text = container.textContent ?? "";
    expect(text).toContain("Claude loops");
    expect(text).toContain("Monitors");
    expect(text).toContain("Watch build");
    expect(container.querySelector('[aria-labelledby="schedule-loops-heading"]')).not.toBeNull();
    expect(container.querySelector('[aria-labelledby="schedule-monitors-heading"]')).not.toBeNull();
    // The schedule list stays domain 1: no projection rows leak into its panel.
    expect(query(container, '[role="tabpanel"]')?.textContent ?? "").not.toContain("Loop job");
  });

  it("marks disabled entries as muted and Disabled, excludes them from today count and dots, and blocks completion", async () => {
    const serverData: ScheduleData = {
      date: schedule.date,
      countToday: 0,
      items: [
        {
          id: "disabled-once", sessionIdOrName: "alpha", whatToDo: "Disabled once",
          time: "09:30", kind: "once", cadence: "Today only", days: [0], completed: false,
          href: "/my/project/alpha", enabled: false,
        },
      ],
      routines: [
        {
          id: "disabled-routine", sessionIdOrName: "alpha", whatToDo: "Disabled routine",
          time: "08:30", cadence: "Daily", days: [0], href: "/my/project/alpha", enabled: false,
        },
      ],
    };
    const empty: ScheduleData = { date: schedule.date, countToday: 0, items: [], routines: [] };
    dom.setFetch((async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: serverData }),
    })) as unknown as typeof fetch);
    const { container } = await mount(empty);
    expect(container.textContent).toContain("0 scheduled");
    expect(container.textContent).toContain("Disabled once");
    expect(container.textContent).toContain("Disabled routine");
    const articles = [...container.querySelectorAll("article")];
    expect(articles).toHaveLength(2);
    for (const article of articles) {
      expect(article.textContent).toContain("Disabled");
      expect(article.className).toContain("opacity-50");
    }
    const completionButtons = [
      ...container.querySelectorAll('button[aria-label^="Mark complete"], button[aria-label^="Mark incomplete"]'),
    ];
    expect(completionButtons).toHaveLength(0);
    const activeDots = [...container.querySelectorAll('[aria-label*="active routine day"]')];
    expect(activeDots).toHaveLength(0);
  });
});


describe("Revision 2 domain separation", () => {
  it("renders three separately labelled sections with independent counts and no merged list", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      ...projectionRoutes,
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Loop job"));

    const headings = [...container.querySelectorAll("h2")].map((node) => node.textContent);
    expect(headings).toContain("Your schedule");
    expect(headings).toContain("Claude loops");
    expect(headings).toContain("Monitors");
    expect(query(container, '[data-testid="schedule-count"]')?.textContent).toBe("2 scheduled");
    expect(query(container, '[data-testid="loops-count"]')?.textContent).toBe("1");
    expect(query(container, '[data-testid="monitors-count"]')?.textContent).toBe("1");

    const scheduleSection = query(container, 'section[aria-labelledby="schedule-your-heading"]')!;
    expect(scheduleSection.textContent).not.toContain("Loop job");
    expect(scheduleSection.textContent).not.toContain("Watch build");
    expect([...scheduleSection.querySelectorAll("article")].map((article) => article.getAttribute("data-source")))
      .toEqual(["schedule", "schedule", "schedule"]);
  });

  it("links domain-1 item and routine titles to detail pages but not projections", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      ...projectionRoutes,
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Watch build"));

    const scheduleSection = query(container, 'section[aria-labelledby="schedule-your-heading"]')!;
    const detailHrefs = [...scheduleSection.querySelectorAll('a[href^="/my/schedule/"]')]
      .map((anchor) => anchor.getAttribute("href"));
    expect(detailHrefs).toContain("/my/schedule/routine-1");
    expect(detailHrefs).toContain("/my/schedule/once-1");
    expect(scheduleSection.textContent).toContain("Morning stretch");
    expect(scheduleSection.textContent).toContain("Call the landlord");

    const loopSection = query(container, 'section[aria-labelledby="schedule-loops-heading"]')!;
    const monitorSection = query(container, 'section[aria-labelledby="schedule-monitors-heading"]')!;
    expect(loopSection.querySelectorAll('a[href^="/my/schedule/"]')).toHaveLength(0);
    expect(monitorSection.querySelectorAll('a[href^="/my/schedule/"]')).toHaveLength(0);
  });

  it("links to Trash from the header action group without adding trash actions to projections", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      ...projectionRoutes,
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Watch build"));

    const breadcrumb = query(container, 'nav[aria-label="Breadcrumb"]');
    expect(breadcrumb?.querySelector('a[href="/my/trash"]')).toBeNull();

    const actions = query(container, '[data-testid="schedule-actions"]') as HTMLElement | null;
    expect(actions).not.toBeNull();
    const trash = actions?.querySelector('a[href="/my/trash"]') as HTMLAnchorElement | null;
    expect(trash?.textContent).toBe("Trash");
    expect(trash?.getAttribute("aria-label")).toBe("Open Trash");
    expect(trash?.nextElementSibling?.getAttribute("data-testid")).toBe("schedule-add");
    expect(actions?.contains(query(container, '[data-testid="schedule-add"]'))).toBe(true);

    const loopSection = query(container, 'section[aria-labelledby="schedule-loops-heading"]')!;
    const monitorSection = query(container, 'section[aria-labelledby="schedule-monitors-heading"]')!;
    for (const section of [loopSection, monitorSection]) {
      expect(section.textContent).not.toContain("Trash");
      expect(section.querySelector('a[href="/my/trash"]')).toBeNull();
    }
  });

  it("keeps loops and monitors read-only with namespaced, source-tagged rows", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      ...projectionRoutes,
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Watch build"));

    const loopSection = query(container, 'section[aria-labelledby="schedule-loops-heading"]')!;
    const monitorSection = query(container, 'section[aria-labelledby="schedule-monitors-heading"]')!;
    const loopRow = loopSection.querySelector("article")!;
    const monitorRow = monitorSection.querySelector("article")!;

    expect(loopRow.getAttribute("data-schedule-id")).toBe("claude:cron:alpha:j1");
    expect(loopRow.getAttribute("data-source")).toBe("loop");
    expect(loopRow.getAttribute("data-readonly")).toBe("true");
    expect(loopRow.textContent).toContain("Claude loop");
    expect(loopRow.textContent).toContain("Read-only");
    expect(monitorRow.getAttribute("data-schedule-id")).toBe("claude:monitor:alpha:m1");
    expect(monitorRow.getAttribute("data-source")).toBe("monitor");
    expect(monitorRow.getAttribute("data-readonly")).toBe("true");
    expect(monitorRow.textContent).toContain("Monitor");
    expect(monitorRow.textContent).toContain("Read-only");
    expect(loopSection.querySelectorAll("button, input, select")).toHaveLength(0);
    expect(monitorSection.querySelectorAll("button, input, select")).toHaveLength(0);
    expect([...container.querySelectorAll("article")].filter((article) => article.querySelector("button[aria-pressed]")))
      .toHaveLength(2);
  });

  it("PATCHes completions with the concurrency token", async () => {
    installRouter({
      "/my/api/schedule": (init) => init?.method === "PATCH"
        ? { body: { success: true, data: { updatedAt: "v2" } } }
        : { body: { success: true, data: tokenSchedule } },
      ...projectionRoutes,
    });
    const { container } = await mount(tokenSchedule);
    await waitFor(() => fetchCalls.some((call) => call.url === "/my/api/loops"));

    const button = query(container, 'button[aria-label="Mark complete: Morning stretch"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    await act(async () => { button.click(); });
    await waitFor(() => fetchCalls.some((call) => call.method === "PATCH"));

    const patch = fetchCalls.find((call) => call.method === "PATCH")!;
    expect(patch.body).toEqual({
      id: "routine-1",
      expectedUpdatedAt: "v1",
      patch: { completed: { date: schedule.date, value: true } },
    });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it("surfaces a 409 conflict, reverts the toggle, and never falls back to localStorage", async () => {
    installRouter({
      "/my/api/schedule": (init) => init?.method === "PATCH"
        ? {
            status: 409,
            ok: false,
            body: {
              success: false,
              error: "conflict",
              data: { id: "routine-1", whatToDo: "Morning stretch", updatedAt: "v2" },
            },
          }
        : { body: { success: true, data: tokenSchedule } },
      ...projectionRoutes,
    });
    const { container } = await mount(tokenSchedule);
    await waitFor(() => fetchCalls.some((call) => call.url === "/my/api/loops"));

    const button = query(container, 'button[aria-label="Mark complete: Morning stretch"]') as HTMLButtonElement;
    await act(async () => { button.click(); });
    await waitFor(() => (container.textContent ?? "").includes("Conflict:"));

    const text = container.textContent ?? "";
    expect(text).toContain("changed on the server");
    expect(text).toContain("Reload to reconcile");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(window.localStorage.getItem(`schedule:completed:${schedule.date}`)).toBeNull();
    expect([...container.querySelectorAll("button")].some((node) => node.textContent === "Reload schedule")).toBe(true);
  });

  it("shows a corruption banner and disables add/completion affordances when writes are paused", async () => {
    const corruptData = {
      ...schedule,
      countToday: 0,
      items: [],
      routines: [],
      recovery: { state: "corrupt", writesPaused: true },
    } as ScheduleData;
    installRouter({
      "/my/api/schedule": { body: { success: true, data: corruptData } },
      "/my/api/loops": { body: { success: true, data: { date: schedule.date, loops: [] } } },
      "/my/api/monitors": { body: { success: true, data: { date: schedule.date, monitors: [] } } },
    });
    const { container } = await mount(corruptData);
    await waitFor(() => (container.textContent ?? "").includes("writes are paused"));

    expect(query(container, '[role="alert"]')?.textContent).toContain("writes are paused");
    const add = query(container, '[data-testid="schedule-add"]')!;
    expect(add.tagName).toBe("BUTTON");
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(query(container, 'button[aria-label^="Mark complete"]')).toBeNull();
    expect(container.textContent).toContain("writes are paused");
  });

  it("scopes a loops failure to loops and keeps monitors and schedule usable", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/loops": { status: 500, ok: false, body: { success: false, error: "sessions offline" } },
      "/my/api/monitors": projectionRoutes["/my/api/monitors"],
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Could not load Claude loops"));

    const text = container.textContent ?? "";
    expect(text).toContain("sessions offline");
    expect(text).toContain("Your schedule is still available");
    expect(text).toContain("Watch build");
    expect(text).not.toContain("Could not load monitors");
    expect(query(container, '[role="tabpanel"]')?.textContent).toContain("Morning stretch");
  });

  it("scopes a monitors failure to monitors and keeps loops usable", async () => {
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/loops": projectionRoutes["/my/api/loops"],
      "/my/api/monitors": { status: 500, ok: false, body: { success: false, error: "monitor feed offline" } },
    });
    const { container } = await mount();
    await waitFor(() => (container.textContent ?? "").includes("Could not load monitors"));

    const text = container.textContent ?? "";
    expect(text).toContain("monitor feed offline");
    expect(text).toContain("Loop job");
    expect(text).not.toContain("Could not load Claude loops");
  });

  it("renders independent empty states for all three domains", async () => {
    installRouter({
      "/my/api/schedule": {
        body: { success: true, data: { date: schedule.date, countToday: 0, items: [], routines: [] } },
      },
      "/my/api/loops": { body: { success: true, data: { date: schedule.date, loops: [] } } },
      "/my/api/monitors": { body: { success: true, data: { date: schedule.date, monitors: [] } } },
    });
    const { container } = await mount({ date: schedule.date, countToday: 0, items: [], routines: [] });
    await waitFor(() => (container.textContent ?? "").includes("No active monitors."));

    const text = container.textContent ?? "";
    expect(text).toContain("Nothing scheduled for Sunday, 22 November.");
    expect(text).toContain("No active Claude loops.");
    expect(text).toContain("No active monitors.");
    expect(query(container, '[data-testid="loops-count"]')?.textContent).toBe("0");
    expect(query(container, '[data-testid="monitors-count"]')?.textContent).toBe("0");
  });
});

describe("ScheduleApp routines section per tab", () => {
  // The Day view carries the routines section; All renders its own flat list.
  it("hides Your routines on the Once tab and restores it on Routines", async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (url: string) => void } }).happyDOM;
    happy?.setURL?.("http://localhost/my/schedule?date=2026-11-22");
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?all=1": { body: allPayload },
      ...projectionRoutes,
    });
    const { container } = await mount();

    const tabNamed = (label: string) =>
      [...container.querySelectorAll('[role="tab"]')]
        .find((node) => node.textContent === label) as HTMLButtonElement;

    expect(container.textContent).toContain("Your routines");

    await act(() => { tabNamed("Once").click(); });
    expect(container.textContent).not.toContain("Your routines");
    expect(container.querySelector("#schedule-routines-heading")).toBeNull();

    await act(() => { tabNamed("Routines").click(); });
    expect(container.textContent).toContain("Your routines");
    expect(container.querySelector("#schedule-routines-heading")).not.toBeNull();
  });

  it("restores Your routines when returning from Once to All", async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (url: string) => void } }).happyDOM;
    happy?.setURL?.("http://localhost/my/schedule?date=2026-11-22");
    installRouter({
      "/my/api/schedule": { body: { success: true, data: schedule } },
      "/my/api/schedule?all=1": { body: allPayload },
      ...projectionRoutes,
    });
    const { container } = await mount();

    const tabNamed = (label: string) =>
      [...container.querySelectorAll('[role="tab"]')]
        .find((node) => node.textContent === label) as HTMLButtonElement;

    await act(() => { tabNamed("Once").click(); });
    expect(container.textContent).not.toContain("Your routines");

    await act(() => { tabNamed("All").click(); });
    expect(container.textContent).toContain("Your routines");
    // The gate is the only thing that changed: the day entries still follow the tab.
    expect(query(container, '[data-testid="schedule-date-picker"]')).not.toBeNull();
  });
});

describe("ScheduleApp tab filtering in the Today list", () => {
  // A user reported the Today list empty with a tab selected while the header
  // still said something was scheduled. The tab id is plural ("routines") but
  // the item kind is singular ("routine"), so the routine filter matched nothing.
  const tabNamed = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll('[role="tab"]')]
      .find((node) => node.textContent === label) as HTMLButtonElement;

  const mountDay = async () =>
    render(<ScheduleApp initial={schedule as ScheduleData} />);

  it("renders the once entry on the Once tab", async () => {
    const { container } = await mountDay();
    await act(() => { tabNamed(container, "Once").click(); });

    const panel = query(container, "#schedule-panel") as HTMLElement;
    expect(panel.textContent).toContain("Call the landlord");
    expect(panel.textContent).not.toContain("Morning stretch");
  });

  it("renders the routine entry on the Routines tab", async () => {
    const { container } = await mountDay();
    await act(() => { tabNamed(container, "Routines").click(); });

    const panel = query(container, "#schedule-panel") as HTMLElement;
    expect(panel.textContent).toContain("Morning stretch");
    expect(panel.textContent).not.toContain("Call the landlord");
  });

  it("keeps the header count and the shown list in agreement per tab", async () => {
    const { container } = await mountDay();

    // All: two entries today, both shown.
    expect(query(container, "#schedule-panel")?.textContent).toContain("2 shown");

    await act(() => { tabNamed(container, "Once").click(); });
    const onceShown = query(container, "#schedule-panel")?.textContent ?? "";
    expect(onceShown).toContain("1 shown");
    const onceCards = container.querySelectorAll("#schedule-panel [data-schedule-id]").length;
    expect(onceCards).toBe(1);

    await act(() => { tabNamed(container, "Routines").click(); });
    const routineShown = query(container, "#schedule-panel")?.textContent ?? "";
    expect(routineShown).toContain("1 shown");
    const routineCards = container.querySelectorAll("#schedule-panel [data-schedule-id]").length;
    expect(routineCards).toBe(1);
  });
});

describe("ScheduleApp header count per tab", () => {
  const tabNamed = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll('[role="tab"]')]
      .find((node) => node.textContent === label) as HTMLButtonElement;

  it("reports the tab's own total, not every entry today", async () => {
    const { container } = await mount();
    const header = () => query(container, '[data-testid="schedule-count"]')?.textContent;

    expect(header()).toBe("2 scheduled");
    await act(() => { tabNamed(container, "Once").click(); });
    expect(header()).toBe("1 scheduled");
    await act(() => { tabNamed(container, "Routines").click(); });
    expect(header()).toBe("1 scheduled");
    await act(() => { tabNamed(container, "All").click(); });
    expect(header()).toBe("2 scheduled");
  });

  it("agrees with the shown count and does not count a disabled entry", async () => {
    const serverData: ScheduleData = {
      date: schedule.date,
      countToday: 1,
      items: [
        {
          id: "disabled-once", sessionIdOrName: "alpha", whatToDo: "Disabled once",
          time: "09:30", kind: "once", cadence: "Today only", days: [0], completed: false,
          href: "/my/project/alpha", enabled: false,
        },
        {
          id: "live-once", sessionIdOrName: "alpha", whatToDo: "Live once",
          time: "11:00", kind: "once", cadence: "Today only", days: [0], completed: false,
          href: "/my/project/alpha",
        },
      ],
      routines: [],
    };
    dom.setFetch((async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: serverData }),
    })) as unknown as typeof fetch);

    const { container } = await mount(serverData);
    await act(() => { tabNamed(container, "Once").click(); });

    // Both rows render, but only the enabled one is counted — header and list agree.
    expect(query(container, "#schedule-panel")?.textContent).toContain("2 shown");
    expect(query(container, '[data-testid="schedule-count"]')?.textContent).toBe("1 scheduled");
  });
});
