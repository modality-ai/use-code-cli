import { describe, expect, it } from "bun:test";
import { buildScheduleData } from "../schedule";
import { entryFromLegacyAdd } from "../schedule-store";

function legacy(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    kind: "once",
    project: "p",
    targetDate: "2026-11-22",
    item: {
      id,
      sessionId: "s",
      sessionName: "n",
      title: id,
      time: "09:00",
      kind: "once",
      cadence: "Today only",
      days: [0],
      completed: false,
      href: "/",
    },
    ...overrides,
  } as any;
}

describe("buildScheduleData (domain 1 only)", () => {
  it("builds items and routines from schedule entries for the date", () => {
    const routine = entryFromLegacyAdd({
      id: "r1",
      title: "Morning stretch",
      kind: "routine",
      project: "alpha",
      targetDate: "2026-11-20",
      item: {
        id: "r1", sessionId: "s1", sessionName: "alpha", title: "Morning stretch",
        time: "08:00", kind: "routine", cadence: "Daily", days: [0, 1, 2, 3, 4, 5, 6],
        completed: false, href: "/my/session/s1",
      },
      routine: {
        id: "r1", sessionId: "s1", title: "Morning stretch", time: "08:00",
        cadence: "Daily", days: [0, 1, 2, 3, 4, 5, 6], href: "/my/session/s1", cron: "0 8 * * *",
      },
    } as any);
    const once = entryFromLegacyAdd(legacy("o1", { title: "Call landlord", targetDate: "2026-11-22" }));

    const data = buildScheduleData([routine, once], new Date("2026-11-22T12:00:00"));
    expect(data.date).toBe("2026-11-22");
    expect(data.items.map((item) => item.title)).toEqual(["Morning stretch", "Call landlord"]);
    expect(data.routines).toHaveLength(1);
    expect(data.countToday).toBe(2);
  });

  it("never contains transcript projection ids or shapes", () => {
    const data = buildScheduleData([entryFromLegacyAdd(legacy("o1"))], new Date("2026-11-22T12:00:00"));
    expect(data.items.some((item) => item.id.startsWith("claude:"))).toBe(false);
    expect((data as any).loops).toBeUndefined();
    expect((data as any).monitors).toBeUndefined();
  });

  it("excludes disabled entries from countToday", () => {
    const disabled = entryFromLegacyAdd(legacy("off", { enabled: false, item: { ...legacy("off").item, enabled: false } }));
    const data = buildScheduleData([disabled], new Date("2026-11-22T12:00:00"));
    expect(data.countToday).toBe(0);
    expect(data.items[0]?.enabled).toBe(false);
  });

  it("selects once items by cron date inside the endsOn window", () => {
    const entry = entryFromLegacyAdd(legacy("once-window"));

    expect(buildScheduleData([entry], new Date("2026-11-21T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2026-11-22T12:00:00")).items).toHaveLength(1);
    expect(buildScheduleData([entry], new Date("2026-11-23T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2025-11-22T12:00:00")).items).toHaveLength(0);
    expect(buildScheduleData([entry], new Date("2027-11-22T12:00:00")).items).toHaveLength(0);
  });

  it("marks per-occurrence completion by date key", () => {
    const entry = entryFromLegacyAdd(legacy("c1"));
    entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
    const data = buildScheduleData([entry], new Date("2026-11-22T12:00:00"));
    expect(data.items[0]?.completed).toBe(true);
  });
});
