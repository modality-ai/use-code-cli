import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { render, cleanIt } from "reshow-unit";
import { SchedulePreview, formatRun } from "../SchedulePreview.client";
import { named } from "../../../../lib/__tests__/named-cases";

const runs = [
  new Date(2026, 10, 23, 9, 0),
  new Date(2026, 10, 24, 9, 0),
  new Date(2026, 10, 25, 9, 0),
];

const query = (container: HTMLElement, selector: string) =>
  container.querySelector(selector) as HTMLElement | null;

afterEach(() => cleanIt({ withoutJsdom: true }));

describe("SchedulePreview", () => {
  it("a one-time item: summary, runs and cron, or why there are no runs", async () => {
    await named("renders the simple once preview with next runs and cron equivalent", async () => {
      const { container } = render(
        <SchedulePreview summary="Today at 09:00" runs={runs} expression="0 9 23 11 *" />,
      );
      const root = container as HTMLElement;
      const text = root.textContent ?? "";
      expect(text).toContain("Today at 09:00");
      expect(text).toContain("Next runs");
      expect(text).toContain("Cron equivalent");
      expect(text).toContain("0 9 23 11 *");
      expect(text).toContain(formatRun(runs[0]!));
      expect(query(root, '[data-testid="crond-job"]')).toBeNull();
      expect(query(root, '[data-testid="routine-preview"]')).toBeNull();
    });
    cleanIt({ withoutJsdom: true });
    await named("shows the empty label when there are no upcoming runs", async () => {
      const { container } = render(
        <SchedulePreview
          summary="Never"
          runs={[]}
          expression="0 0 31 2 *"
          emptyLabel="No upcoming runs before this end date"
        />,
      );
      const text = (container as HTMLElement).textContent ?? "";
      expect(text).toContain("No upcoming runs before this end date");
    });
  });

  it("a routine: its rule, days, runs, and enabled and end chips", async () => {
    await named("renders the crond job, day pills, runs, and enabled/ends chips for routines", async () => {
      const { container } = render(
        <SchedulePreview
          summary="Every Mon, Wed, Fri at 09:00"
          runs={runs}
          expression="0 9 * * 1,3,5"
          routine
          days={[1, 3, 5]}
          enabled
          ends="On a date"
          endsOn="2026-12-01"
        />,
      );
      const root = container as HTMLElement;

      const crond = query(root, '[data-testid="crond-job"]')!;
      expect(crond.querySelector("code")?.textContent).toBe("0 9 * * 1,3,5");
      // The headline already states the schedule; the crond box shows only the rule.
      expect(crond.textContent).toBe("0 9 * * 1,3,5");
      expect(root.textContent).toContain("Every Mon, Wed, Fri at 09:00");

      const routine = query(root, '[data-testid="routine-preview"]')!;
      expect(routine.textContent).toContain("Next runs");
      expect(routine.textContent).toContain("Enabled");
      expect(routine.textContent).toContain("Ends 2026-12-01");
      expect(routine.textContent).toContain("Runs on Monday, Wednesday, Friday");
      expect(formatRun(runs[2]!)).not.toBe("");

      const active = [...routine.querySelectorAll('[data-day][data-active="true"]')].map(
        (pill) => pill.getAttribute("data-day"),
      );
      expect(active).toEqual(["1", "3", "5"]);
      expect(root.textContent).not.toContain("Cron equivalent");
    });
    cleanIt({ withoutJsdom: true });
    await named("shows Disabled and No end when the routine is off and open-ended", async () => {
      const { container } = render(
        <SchedulePreview
          summary="Every day at 09:00"
          runs={runs}
          expression="0 9 * * *"
          routine
          days={[0, 1, 2, 3, 4, 5, 6]}
          enabled={false}
        />,
      );
      const routine = query(container as HTMLElement, '[data-testid="routine-preview"]')!;
      expect(routine.textContent).toContain("Disabled");
      expect(routine.textContent).toContain("No end");
      expect(routine.querySelectorAll('[data-day][data-active="true"]').length).toBe(7);
    });
  });
});
