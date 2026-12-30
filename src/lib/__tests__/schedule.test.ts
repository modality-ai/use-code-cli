import { describe, expect, it } from "bun:test";
import type { ScheduleDraft } from "../../web/my/schedule/schedule-model";
import { buildScheduleData } from "../schedule";
import { entryFromDraft } from "../stores/helper/schedule-entry";

type DraftItem = ScheduleDraft["item"];

interface DraftOverrides {
  whatToDo?: string;
  enabled?: boolean;
  targetDate?: string;
  item?: DraftItem;
}

function draft(id: string, overrides: DraftOverrides = {}): ScheduleDraft {
  return {
    id,
    whatToDo: overrides.whatToDo ?? id,
    kind: "once",
    project: "p",
    targetDate: overrides.targetDate ?? "2026-11-22",
    item: overrides.item ?? {
      id,
      sessionIdOrName: "s",
      whatToDo: id,
      time: "09:00",
      kind: "once",
      cadence: "Today only",
      days: [0],
      completed: false,
      href: "/",
    },
    enabled: overrides.enabled,
  };
}

describe("buildScheduleData (domain 1 only)", () => {
  it("builds items and routines from schedule entries for the date", () => {
    const routineDraft: ScheduleDraft = {
      id: "r1",
      whatToDo: "Morning stretch",
      kind: "routine",
      project: "alpha",
      targetDate: "2026-11-20",
      item: {
        id: "r1", sessionIdOrName: "alpha", whatToDo: "Morning stretch",
        time: "08:00", kind: "routine", cadence: "Daily", days: [0, 1, 2, 3, 4, 5, 6],
        completed: false, href: "/my/session/s1",
      },
      routine: {
        id: "r1", sessionIdOrName: "alpha", whatToDo: "Morning stretch", time: "08:00",
        cadence: "Daily", days: [0, 1, 2, 3, 4, 5, 6], href: "/my/session/s1", cron: "0 8 * * *",
      },
    };
    const routine = entryFromDraft(routineDraft);
    const once = entryFromDraft(draft("o1", { whatToDo: "Call landlord" }));

    const data = buildScheduleData([routine, once], new Date("2026-11-22T12:00:00"));
    expect(data.date).toBe("2026-11-22");
    expect(data.items.map((item) => item.whatToDo)).toEqual(["Morning stretch", "Call landlord"]);
    expect(data.routines).toHaveLength(1);
    expect(data.items[1]).toMatchObject({ sessionIdOrName: "s" });
    expect(data.items[1]).not.toHaveProperty("sessionName");
    expect(data.items[1]).not.toHaveProperty("sessionId");
    expect(data.routines[0]).toMatchObject({ sessionIdOrName: "alpha" });
    expect(data.routines[0]).not.toHaveProperty("sessionName");
    expect(data.routines[0]).not.toHaveProperty("sessionId");
    expect(data.countToday).toBe(2);
  });

  it("never contains transcript projection ids or shapes", () => {
    const data = buildScheduleData([entryFromDraft(draft("o1"))], new Date("2026-11-22T12:00:00"));
    expect(data.items.some((item) => item.id.startsWith("claude:"))).toBe(false);
    expect(data).not.toHaveProperty("loops");
    expect(data).not.toHaveProperty("monitors");
  });

  it("excludes disabled entries from countToday", () => {
    const disabled = entryFromDraft(draft("off", {
      enabled: false,
      item: { ...draft("off").item, enabled: false },
    }));
    const data = buildScheduleData([disabled], new Date("2026-11-22T12:00:00"));
    expect(data.countToday).toBe(0);
    expect(data.items[0]?.enabled).toBe(false);
  });

  it("selects once items by cron date inside the endsOn window", () => {
    const entry = entryFromDraft(draft("once-window"));

    expect(buildScheduleData([entry], new Date("2026-11-21T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2026-11-22T12:00:00")).items).toHaveLength(1);
    expect(buildScheduleData([entry], new Date("2026-11-23T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2025-11-22T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2027-11-22T12:00:00")).items).toHaveLength(0);
  });

  it("marks per-occurrence completion by date key", () => {
    const entry = entryFromDraft(draft("c1"));
    entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
    const data = buildScheduleData([entry], new Date("2026-11-22T12:00:00"));
    expect(data.items[0]?.completed).toBe(true);
  });
});
