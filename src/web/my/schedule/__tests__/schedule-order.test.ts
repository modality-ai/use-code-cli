import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { sortAllEntries, type OrderableEntry } from "../schedule-order";

const entry = (id: string, cron: string, endsOn: string | null = null, whatToDo = id): OrderableEntry => ({
  id,
  whatToDo,
  endsOn,
  timing: { cron },
});

// The pair that used to flip: a twice-daily rule and a Friday-only one. By
// next run, multi-1 sorted after routine-2 between 09:00 and 18:00.
const entries = [
  entry("routine-2", "0 17 * * 5"),
  entry("once-2", "0 9 1 12 *", "2026-12-01"),
  entry("multi-1", "0 9,18 * * *"),
  entry("once-1", "0 10 22 11 *", "2026-11-22"),
];
const expected = ["once-1", "once-2", "multi-1", "routine-2"];

afterEach(() => {
  setSystemTime();
});

describe("sortAllEntries", () => {
  it("gives the same order regardless of the clock", () => {
    for (const at of ["2026-12-16T08:30:00Z", "2026-12-16T12:00:00Z", "2026-12-18T17:30:00Z", "2026-12-16T23:00:00Z"]) {
      setSystemTime(new Date(at));
      expect(sortAllEntries(entries).map((e) => e.id)).toEqual(expected);
    }
  });

  it("puts entries with an end date first, soonest end first", () => {
    const sorted = sortAllEntries([entry("open", "0 1 * * *"), entry("late", "0 1 * * *", "2027-01-01"), entry("soon", "0 23 * * *", "2026-12-20")]);
    expect(sorted.map((e) => e.id)).toEqual(["soon", "late", "open"]);
  });

  it("breaks time ties by title, then by id", () => {
    const sorted = sortAllEntries([
      entry("b", "0 9 * * *", null, "Same"),
      entry("z", "0 9 * * *", null, "Alpha"),
      entry("a", "0 9 * * *", null, "Same"),
    ]);
    expect(sorted.map((e) => e.id)).toEqual(["z", "a", "b"]);
  });

  it("does not mutate its input", () => {
    const input = [...entries];
    sortAllEntries(input);
    expect(input.map((e) => e.id)).toEqual(entries.map((e) => e.id));
  });
});
