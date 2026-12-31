import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { sortAllEntries, type OrderableEntry } from "../schedule-order";
import { named } from "../../../../lib/__tests__/named-cases";

const entry = (id: string, cron: string, endsOn: string | null = null, whatToDo = id): OrderableEntry => ({
  id,
  whatToDo,
  endsOn,
  timing: { cron },
});

// REASON: multi-1 and routine-2 are here because sorting by next run would swap them between 09:00 and 18:00.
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

  it("end dates first, soonest first; ties by title, then id; the input is not changed", async () => {
    await named("puts entries with an end date first, soonest end first", async () => {
      const sorted = sortAllEntries([entry("open", "0 1 * * *"), entry("late", "0 1 * * *", "2027-01-01"), entry("soon", "0 23 * * *", "2026-12-20")]);
      expect(sorted.map((e) => e.id)).toEqual(["soon", "late", "open"]);
    });
    await named("then by the time of day, before the title", async () => {
      const sorted = sortAllEntries([entry("late", "0 17 * * *", null, "Alpha"), entry("early", "0 9 * * *", null, "Zulu")]);
      expect(sorted.map((e) => e.id)).toEqual(["early", "late"]);
    });
    await named("breaks time ties by title, then by id", async () => {
      const sorted = sortAllEntries([
        entry("b", "0 9 * * *", null, "Same"),
        entry("z", "0 9 * * *", null, "Alpha"),
        entry("a", "0 9 * * *", null, "Same"),
      ]);
      expect(sorted.map((e) => e.id)).toEqual(["z", "a", "b"]);
    });
    await named("compares titles as shown, without markdown heading marks", async () => {
      const sorted = sortAllEntries([entry("z", "0 9 * * *", null, "# Zulu report"), entry("a", "0 9 * * *", null, "Alpha report")]);
      expect(sorted.map((e) => e.id)).toEqual(["a", "z"]);
    });
    await named("does not mutate its input", async () => {
      const input = [...entries];
      sortAllEntries(input);
      expect(input.map((e) => e.id)).toEqual(entries.map((e) => e.id));
    });
  });
});
