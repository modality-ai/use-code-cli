import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ScheduleEntry } from "../../../../../lib/stores/helper/schedule-entry";
import ScheduleDetailPage, { loadData } from "../page";

const entry: ScheduleEntry = {
  id: "sched_detail",
  origin: "user",
  clientId: "local-detail",
  externalRef: null,
  project: "alpha",
  whatToDo: "Evening walk",
  notes: "Bring shoes",
  href: "/my/project/alpha",
  sessionIdOrName: "alpha",
  timing: { kind: "once", cron: "0 18 22 11 *", timeZone: "UTC" },
  enabled: true,
  runnable: true,
    sessionId: null,
    dispatches: {},
  startsAt: "2026-11-22T18:00:00.000Z",
  endsOn: "2026-11-22",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-21T10:00:00.000Z",
  completions: {},
  deletedAt: null,
};

const payload = {
  success: true as const,
  data: { entry, recovery: { state: "ok" as const, writesPaused: false } },
};

describe("schedule detail route", () => {
  it("reads id from params and props", async () => {
    expect((await loadData({ params: { id: "sched_detail" } })).id).toBe("sched_detail");
    expect((await loadData({ id: "sched_prop" })).id).toBe("sched_prop");
    expect((await loadData()).id).toBe("");
  });

  it("renders the detail component from boot props", () => {
    const html = renderToStaticMarkup(
      React.createElement(ScheduleDetailPage, { id: entry.id, initial: payload }),
    );
    expect(html).toContain("Home");
    expect(html).toContain("Schedule");
    expect(html).toContain("Evening walk");
    expect(html).toContain("Bring shoes");
  });
});
