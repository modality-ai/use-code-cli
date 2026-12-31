import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import "reshow-unit";
import { clearScheduleStorage } from "./helpers";
import {
  addDays,
  headerDate,
  longDate,
  parseDate,
  shortDate,
  todayKey,
  weekOf,
} from "../../../../lib/schedule-date";
import {
  emptySchedule,
  scheduleTitle,
  setScheduleNotice,
  takeScheduleNotice,
} from "../schedule-model";
import { named } from "../../../../lib/__tests__/named-cases";

beforeEach(clearScheduleStorage);
afterEach(clearScheduleStorage);

describe("schedule-model date helpers", () => {
  it("a day key: parsed to noon, now for a bad one, today's in the same form", async () => {
    await named("parses a valid YYYY-MM-DD key into a noon date", async () => {
      const d = parseDate("2026-11-22");
      expect(d.getFullYear()).toBe(2026);
      expect(d.getMonth()).toBe(10);
      expect(d.getDate()).toBe(22);
      expect(d.getHours()).toBe(12);
    });
    await named("falls back to now for an invalid key", async () => {
      const before = Date.now();
      const d = parseDate("not-a-date");
      expect(d.getTime()).toBeGreaterThanOrEqual(before - 1000);
    });
    await named("todayKey returns YYYY-MM-DD", async () => {
      expect(todayKey()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });

  it("formats a key, adds days over month and year ends, and gives its week", async () => {
    await named("formats header/long/short dates from a key", async () => {
      expect(headerDate("2026-11-22")).toBe("Sunday, 22 Nov");
      expect(longDate("2026-11-22")).toBe("Sunday, 22 November");
      expect(shortDate("2026-11-22")).toBe("Nov 22");
    });
    await named("adds days to a date key", async () => {
      expect(addDays("2026-11-22", 1)).toBe("2026-11-23");
      expect(addDays("2026-11-30", 2)).toBe("2026-12-02");
      expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    });
    await named("returns a 7-day week starting Sunday", async () => {
      const week = weekOf("2026-11-22");
      expect(week.length).toBe(7);
      expect(week[0]!.getDate()).toBe(22);
      expect(week[6]!.getDate()).toBe(28);
    });
  });

  it("builds an empty schedule", () => {
    expect(emptySchedule("2026-11-22")).toEqual({ date: "2026-11-22", countToday: 0, items: [], routines: [] });
  });
});

describe("schedule-model notice storage", () => {
  it("sets and takes a notice, clearing it", () => {
    setScheduleNotice("hello");
    expect(takeScheduleNotice()).toBe("hello");
    expect(takeScheduleNotice()).toBeNull();
  });
});

describe("scheduleTitle", () => {
  it("names an entry by its first line, adding lines while that is too short", () => {
    expect(scheduleTitle("Evening walk")).toBe("Evening walk");
    expect(scheduleTitle("\n# Hourly report\n\nstep one")).toBe("Hourly report");
    expect(scheduleTitle("Pepper \n\n任務：定期執行台指期報告\n\n時區：台北")).toBe("Pepper · 任務：定期執行台指期報告");
    expect(scheduleTitle("Pepper")).toBe("Pepper");
    expect(scheduleTitle("")).toBe("");
    expect(Array.from(scheduleTitle("x".repeat(500)))).toHaveLength(120);
  });
});
