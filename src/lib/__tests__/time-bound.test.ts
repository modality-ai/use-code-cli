import { describe, expect, it } from "bun:test";
import { parseTimeBound } from "../time-bound";
import { inTurn } from "./named-cases";

// 2026-12-20 08:20:00 local time.
const NOW = new Date(2026, 11, 20, 8, 20, 0).getTime();

describe("parseTimeBound", () => {
  it("a relative age in a unit, or bare minutes", () => inTurn({
    "reads a relative age in minutes, hours, days and weeks": () => {
      expect(parseTimeBound("30m", { now: NOW })).toBe(NOW - 30 * 60_000);
      expect(parseTimeBound("2h", { now: NOW })).toBe(NOW - 2 * 3_600_000);
      expect(parseTimeBound("7d", { now: NOW })).toBe(NOW - 7 * 86_400_000);
      expect(parseTimeBound("1w", { now: NOW })).toBe(NOW - 604_800_000);
    },
    "treats a bare number as minutes": () => {
      expect(parseTimeBound("90", { now: NOW })).toBe(NOW - 90 * 60_000);
    },
  }));

  it("a date is local midnight, or the end of the day for --until; a time stays exact", () => inTurn({
    "reads a date as local midnight": () => {
      expect(parseTimeBound("2026-12-20", { now: NOW })).toBe(new Date(2026, 11, 20).getTime());
    },
    "reads a bare date as the end of the day for an --until bound": () => {
      expect(parseTimeBound("2026-12-20", { now: NOW, bareDateEnd: true })).toBe(
        new Date(2026, 11, 20, 23, 59, 59, 999).getTime(),
      );
    },
    "keeps an explicit time exact even for an --until bound": () => {
      expect(parseTimeBound("2026-12-20 12:00", { now: NOW, bareDateEnd: true })).toBe(
        new Date(2026, 11, 20, 12, 0).getTime(),
      );
    },
    "reads a date with a time": () => {
      expect(parseTimeBound("2026-12-20 08:15", { now: NOW })).toBe(
        new Date(2026, 11, 20, 8, 15).getTime(),
      );
      expect(parseTimeBound("2026-12-20T08:15:12", { now: NOW })).toBe(
        new Date(2026, 11, 20, 8, 15, 12).getTime(),
      );
    },
  }));

  it("puts a clock time on the day that makes the bound make sense", () => {
    // 23:00 as a --since bound at 08:20 means yesterday evening.
    expect(parseTimeBound("23:00", { now: NOW, direction: "past" })).toBe(
      new Date(2026, 11, 19, 23, 0).getTime(),
    );
    // 23:00 as an --until bound means tonight.
    expect(parseTimeBound("23:00", { now: NOW, direction: "future" })).toBe(
      new Date(2026, 11, 20, 23, 0).getTime(),
    );
    // A time already past stays today for --since.
    expect(parseTimeBound("08:15", { now: NOW, direction: "past" })).toBe(
      new Date(2026, 11, 20, 8, 15).getTime(),
    );
  });

  it("rejects what is not a time, or overflows", () => inTurn({
    "rejects text that is not a time": () => {
      expect(parseTimeBound("yesterday-ish", { now: NOW })).toBeUndefined();
      expect(parseTimeBound("", { now: NOW })).toBeUndefined();
      expect(parseTimeBound("12:99", { now: NOW })).toBeUndefined();
    },
    "rejects a date whose time fields overflow instead of rolling them over": () => {
      expect(parseTimeBound("2026-12-20 08:60", { now: NOW })).toBeUndefined();
      expect(parseTimeBound("2026-12-20 24:00", { now: NOW })).toBeUndefined();
      expect(parseTimeBound("2026-12-20 08:15:60", { now: NOW })).toBeUndefined();
    },
  }));
});
