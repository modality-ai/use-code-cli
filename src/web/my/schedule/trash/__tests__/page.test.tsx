import { describe, expect, it } from "bun:test";
import ScheduleTrashPage, { loadData } from "../page";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";

describe("schedule trash route", () => {
  it("renders the trash client root", () => {
    const initial = {
      success: true as const,
      data: { entries: [], count: 0, recovery: { state: "ok" as const, writesPaused: false } },
    };
    const html = renderToStaticMarkup(React.createElement(ScheduleTrashPage, { initial }));
    expect(html).toContain('data-testid="schedule-trash"');
    expect(html).toContain("Trash is empty.");
  });

  it("passes an initial payload through loadData", async () => {
    expect(await loadData()).toEqual({ initial: null });
  });
});
