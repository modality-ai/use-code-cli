import { describe, expect, it } from "bun:test";
import { cronFirstTime, cronMatchesMinute, cronSummary, cronTime, cronWeekdays, isCronValid, nextCronRuns, nextCronTime, NO_NEXT_RUN, normalizeCron, onceCron, scheduleCron, scheduleLocalParts, splitCron, timeCron } from "../cron";
import { named } from "./named-cases";

const now = new Date(2026, 10, 22, 12, 0);

describe("cron helpers", () => {
  it("splits and normalizes 5-field and 6-field rules", () => {
    expect(splitCron("30 7 * * 1-5")).toEqual({ minute: "30", hour: "7", day: "*", month: "*", weekday: "1-5" });
    expect(normalizeCron("0 30 9 * * *")).toBe("30 9 * * *");
  });

  it("summarizes daily, weekly, and named weekday rules", () => {
    expect(cronSummary("0 8 * * *")).toBe("At 08:00, every day");
    expect(cronSummary("0 18 * * 1,3,5")).toBe("At 18:00, Mon, Wed, Fri");
    expect(cronSummary("30 7 * * 1-5")).toBe("At 07:30, Monday to Friday");
    expect(cronSummary("0 9 * * mon-wed")).toBe("At 09:00, Monday to Wednesday");
  });

  it("derives time and weekdays for display", () => {
    expect(cronTime("30 7 * * 1-5")).toBe("07:30");
    expect(cronTime("*/5 * * * *")).toBe("--:--");
    expect(cronWeekdays("0 18 * * 1,3,5")).toEqual([1, 3, 5]);
    expect(cronWeekdays("* * * * *")).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("computes the next runs, by weekday and up to a bound", async () => {
    await named("computes the next three daily runs", async () => {
      const runs = nextCronRuns("0 8 * * *", now, 3);
      expect(runs.map((date) => `${date.getDay()} ${date.getDate()} ${date.getHours()}:${date.getMinutes()}`)).toEqual([
        "1 23 8:0",
        "2 24 8:0",
        "3 25 8:0",
      ]);
    });
    await named("respects an inclusive upper bound", async () => {
      const until = new Date(2026, 10, 23, 23, 59, 59, 999);
      const runs = nextCronRuns("0 8 * * *", now, 3, until);
      expect(runs.map((date) => `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${date.getMinutes()}`)).toEqual([
        "11/23 8:0",
      ]);
    });
    await named("computes weekday-restricted and named-day runs", async () => {
      const weekdayRuns = nextCronRuns("30 7 * * 1-5", now, 2);
      expect(weekdayRuns.map((date) => `${date.getDay()} ${date.getDate()} ${date.getHours()}:${date.getMinutes()}`)).toEqual([
        "1 23 7:30",
        "2 24 7:30",
      ]);
      const namedRuns = nextCronRuns("0 18 * * mon,wed,fri", now, 3);
      expect(namedRuns.map((date) => date.getDay())).toEqual([1, 3, 5]);
    });
  });
});

describe("cron validity and timeCron", () => {
  it("validates well-formed rules and rejects too few fields", () => {
    expect(isCronValid("0 8 * * *")).toBe(true);
    expect(isCronValid("0 8 * *")).toBe(false);
    expect(isCronValid("* * * * *")).toBe(true);
  });

  it("builds a rule from a time, weekdays or a date", async () => {
    await named("builds a cron expression from a HH:MM time", async () => {
      expect(timeCron("07:30")).toBe("30 7 * * *");
      expect(timeCron("07:30", [1, 3, 5])).toBe("30 7 * * 1,3,5");
    });
    await named("builds a date-specific once cron from a date and time", async () => {
      expect(onceCron("2026-11-22", "18:00")).toBe("0 18 22 11 *");
      expect(onceCron("2026-12-02", "09:05")).toBe("5 9 2 12 *");
    });
  });
});

describe("cronMatchesMinute", () => {
  it("matches the exact local minute, in every field and in the requested timezone", async () => {
    await named("matches the exact local minute and hour only", async () => {
      const at = new Date("2026-12-03T09:00:00Z");
      expect(cronMatchesMinute("0 9 * * *", at, "UTC")).toBe(true);
      expect(cronMatchesMinute("1 9 * * *", at, "UTC")).toBe(false);
      expect(cronMatchesMinute("0 10 * * *", at, "UTC")).toBe(false);
    });
    await named("supports minute steps", async () => {
      const at = new Date("2026-12-03T09:05:00Z");
      expect(cronMatchesMinute("*/5 * * * *", at, "UTC")).toBe(true);
      expect(cronMatchesMinute("*/5 * * * *", new Date("2026-12-03T09:06:00Z"), "UTC")).toBe(false);
    });
    await named("respects weekday restrictions", async () => {
      const weekday = new Date("2026-12-03T09:00:00Z");
      const weekend = new Date("2026-12-05T09:00:00Z");
      expect(cronMatchesMinute("0 9 * * 1-5", weekday, "UTC")).toBe(true);
      expect(cronMatchesMinute("0 9 * * 1-5", weekend, "UTC")).toBe(false);
    });
    await named("respects day-of-month and month restrictions", async () => {
      const at = new Date("2026-12-15T14:30:00Z");
      expect(cronMatchesMinute("30 14 15 12 *", at, "UTC")).toBe(true);
      expect(cronMatchesMinute("30 14 16 12 *", at, "UTC")).toBe(false);
      expect(cronMatchesMinute("30 14 15 11 *", at, "UTC")).toBe(false);
    });
    await named("treats ? as unrestricted in the day and weekday fields", async () => {
      const results = [
        cronMatchesMinute("0 9 ? * 1-5", new Date("2026-12-03T09:00:00Z"), "UTC"),
        cronMatchesMinute("0 9 ? * 1-5", new Date("2026-12-05T09:00:00Z"), "UTC"),
        cronMatchesMinute("0 9 3 ? *", new Date("2026-12-03T09:00:00Z"), "UTC"),
        cronMatchesMinute("0 9 4 ? *", new Date("2026-12-03T09:00:00Z"), "UTC"),
      ];
      expect(results).toEqual([true, false, true, false]);
    });
    await named("uses the requested timezone, including across a date boundary", async () => {
      const at = new Date("2026-12-03T16:30:00Z");
      expect(cronMatchesMinute("30 0 4 12 *", at, "Asia/Taipei")).toBe(true);
      expect(cronMatchesMinute("30 0 4 12 *", at, "UTC")).toBe(false);
    });
  });

  it("returns false for invalid cron rules and timezones", () => {
    const at = new Date("2026-12-03T09:00:00Z");
    expect(cronMatchesMinute("not a cron", at, "UTC")).toBe(false);
    expect(cronMatchesMinute("99 * * * *", at, "UTC")).toBe(false);
    expect(cronMatchesMinute("* * * * *", at, "Not/AZone")).toBe(false);
  });
});

describe("scheduleLocalParts", () => {
  it("returns the local date key and HH:mm across a date boundary", () => {
    const at = new Date("2026-12-03T16:30:00Z");
    expect(scheduleLocalParts(at, "Asia/Taipei")).toEqual({
      dateKey: "2026-12-04",
      time: "00:30",
      year: 2026,
      month: 12,
      day: 4,
      hour: 0,
      minute: 30,
      weekday: 5,
    });
    expect(scheduleLocalParts(at, "UTC")).toMatchObject({
      dateKey: "2026-12-03",
      time: "16:30",
      weekday: 4,
    });
  });
});

describe("scheduleCron", () => {
  it("translates each schedule mode to a rule", async () => {
    await named("translates daily mode from the time alone", async () => {
      expect(scheduleCron({ mode: "daily", time: "08:00" })).toBe("0 8 * * *");
      expect(scheduleCron({ mode: "daily", time: "08:00", weekdays: [1, 3] })).toBe("0 8 * * *");
    });
    await named("translates weekly mode with sorted, de-duplicated weekdays", async () => {
      expect(scheduleCron({ mode: "weekly", time: "07:30", weekdays: [5, 1, 3, 1] })).toBe("30 7 * * 1,3,5");
      expect(scheduleCron({ mode: "weekly", time: "07:30", weekdays: [] })).toBe("30 7 * * *");
      expect(scheduleCron({ mode: "weekly", time: "07:30" })).toBe("30 7 * * *");
    });
    await named("normalizes an explicit cron rule", async () => {
      expect(scheduleCron({ mode: "cron", time: "08:00", cronRule: "0 30 9 * * *" })).toBe("30 9 * * *");
    });
    await named("normalizes a missing or empty cron rule to every minute", async () => {
      expect(scheduleCron({ mode: "cron", time: "08:00" })).toBe("* * * * *");
      expect(scheduleCron({ mode: "cron", time: "08:00", cronRule: "" })).toBe("* * * * *");
    });
  });
});

describe("nextCronTime", () => {
  it("shows the next run's time", async () => {
    await named("shows the next run for a single-time rule", async () => {
      expect(nextCronTime("0 8 * * *", now)).toBe("08:00");
    });
    await named("shows the next run when the rule has several times", async () => {
      // 12:00 now: the 09:00 run is past, so the next one is 18:00.
      expect(nextCronTime("0 9,18 * * *", now)).toBe("18:00");
      expect(nextCronTime("0 9,18 * * *", new Date(2026, 10, 22, 8, 0))).toBe("09:00");
    });
    await named("shows the next run for a step rule", async () => {
      expect(nextCronTime("*/15 * * * *", now)).toBe("12:15");
    });
  });

  it("falls back to --:-- for an invalid rule or one that never runs", async () => {
    await named("falls back to --:-- for an invalid rule", async () => {
      expect(nextCronTime("not a cron", now)).toBe(NO_NEXT_RUN);
      expect(nextCronTime("0 8 * *", now)).toBe(NO_NEXT_RUN);
    });
    await named("falls back to --:-- when there is no run inside the search window", async () => {
      // 30 February never exists: valid fields, no run inside the two-year window.
      expect(nextCronRuns("0 0 30 2 *", now, 1)).toEqual([]);
      expect(nextCronTime("0 0 30 2 *", now)).toBe(NO_NEXT_RUN);
    });
  });
});

describe("cronFirstTime", () => {
  it("is the earliest time of day, whatever the clock says", async () => {
    await named("is the earliest time of day, whatever the clock says", async () => {
      expect(cronFirstTime("0 9,18 * * *")).toBe("09:00");
      expect(cronFirstTime("30 18,9 * * *")).toBe("09:30");
      expect(cronFirstTime("0 17 * * 5")).toBe("17:00");
      expect(cronFirstTime("15,45 8-10 * * *")).toBe("08:15");
      expect(cronFirstTime("*/20 */6 * * *")).toBe("00:00");
    });
    await named("matches cronTime for a single fixed time", async () => {
      expect(cronFirstTime("5 7 * * 1")).toBe(cronTime("5 7 * * 1"));
    });
    await named("falls back to NO_NEXT_RUN for an invalid rule", async () => {
      expect(cronFirstTime("not a cron")).toBe(NO_NEXT_RUN);
    });
  });
});
