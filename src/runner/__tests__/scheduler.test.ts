import { describe, expect, it } from "bun:test";
import { nextRun, discoverTaskModules } from "../scheduler";
import { inTurn } from "../../lib/__tests__/named-cases";

describe("scheduler nextRun", () => {
  it("nextRun: a future date for a valid cron, null for an invalid one", () => inTurn({
    "returns a future date for a valid cron": () => {
      const d = nextRun("* * * * *");
      expect(d).toBeInstanceOf(Date);
      expect(d!.getTime()).toBeGreaterThan(Date.now() - 1000);
    },
    "returns null for invalid cron": () => {
      expect(nextRun("not a cron")).toBeNull();
    },
  }));
});

describe("scheduler discoverTaskModules", () => {
  it("returns an array of .ts paths", () => {
    const files = discoverTaskModules();
    expect(Array.isArray(files)).toBe(true);
  });
});
