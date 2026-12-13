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
  setScheduleNotice,
  takeScheduleNotice,
} from "../schedule-model";

beforeEach(clearScheduleStorage);
afterEach(clearScheduleStorage);

describe("schedule-model date helpers", () => {
  it("parses a valid YYYY-MM-DD key into a noon date", () => {
    const d = parseDate("2026-11-22");
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(10);
    expect(d.getDate()).toBe(22);
    expect(d.getHours()).toBe(12);
  });

  it("falls back to now for an invalid key", () => {
    const before = Date.now();
    const d = parseDate("not-a-date");
    expect(d.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("formats header/long/short dates from a key", () => {
    expect(headerDate("2026-11-22")).toBe("Sunday, 22 Nov");
    expect(longDate("2026-11-22")).toBe("Sunday, 22 November");
    expect(shortDate("2026-11-22")).toBe("Nov 22");
  });

  it("adds days to a date key", () => {
    expect(addDays("2026-11-22", 1)).toBe("2026-11-23");
    expect(addDays("2026-11-30", 2)).toBe("2026-12-02");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("returns a 7-day week starting Sunday", () => {
    const week = weekOf("2026-11-22");
    expect(week.length).toBe(7);
    expect(week[0]!.getDate()).toBe(22);
    expect(week[6]!.getDate()).toBe(28);
  });

  it("builds an empty schedule", () => {
    expect(emptySchedule("2026-11-22")).toEqual({ date: "2026-11-22", countToday: 0, items: [], routines: [] });
  });

  it("todayKey returns YYYY-MM-DD", () => {
    expect(todayKey()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("schedule-model notice storage", () => {
  it("sets and takes a notice, clearing it", () => {
    setScheduleNotice("hello");
    expect(takeScheduleNotice()).toBe("hello");
    expect(takeScheduleNotice()).toBeNull();
  });

  it("returns null when no notice", () => {
    expect(takeScheduleNotice()).toBeNull();
  });
});
