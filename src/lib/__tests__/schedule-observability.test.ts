import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryFromDraft } from "../stores/helper/schedule-entry";
import {
  formatMissedNote,
  missedOccurrences,
  readSchedulerHeartbeat,
  schedulerHeartbeatFile,
  writeSchedulerHeartbeat,
} from "../schedule-observability";
import { named } from "./named-cases";

const testHome = mkdtempSync(join(tmpdir(), "schedule-observability-"));
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

function routine(
  cron = "30 8 * * *",
  options: { timeZone?: string; startsAt?: string; endsOn?: string | null } = {},
) {
  const entry = entryFromDraft({
    id: "draft-1",
    whatToDo: "Daily news",
    kind: "routine",
    project: "alpha",
    targetDate: "2026-12-03",
    item: {
      id: "draft-1",
      sessionIdOrName: "news",
      whatToDo: "Daily news",
      time: "08:30",
      kind: "routine",
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      completed: false,
      href: "/my/session/news",
    },
    routine: {
      id: "draft-1",
      sessionIdOrName: "news",
      whatToDo: "Daily news",
      time: "08:30",
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      href: "/my/session/news",
      cron,
    },
  });
  entry.timing = { kind: "routine", cron, timeZone: options.timeZone ?? "Asia/Taipei" };
  entry.startsAt = options.startsAt ?? "2026-12-01T00:00:00.000Z";
  entry.endsOn = options.endsOn ?? null;
  return entry;
}

describe("missedOccurrences", () => {
  it("finds the unmarked occurrences between two ticks, for a live entry in its date range", async () => {
    await named("finds the occurrence that matched between two ticks", async () => {
      const entry = routine();
      const missed = missedOccurrences(
        entry,
        new Date("2026-12-10T00:22:00Z"),
        new Date("2026-12-10T00:37:00Z"),
      );
      expect(missed).toEqual(["2026-12-10T08:30"]);
    });
    await named("returns nothing when no cron minute falls in the window", async () => {
      const entry = routine();
      const missed = missedOccurrences(
        entry,
        new Date("2026-12-10T00:31:00Z"),
        new Date("2026-12-10T00:37:00Z"),
      );
      expect(missed).toEqual([]);
    });
    await named("skips occurrences that already have a marker of any state", async () => {
      const entry = routine();
      entry.dispatches["2026-12-10T08:30"] = {
        state: "sent",
        at: "2026-12-10T00:30:00.000Z",
        sessionId: "news",
        attempts: 1,
      };
      const missed = missedOccurrences(
        entry,
        new Date("2026-12-10T00:22:00Z"),
        new Date("2026-12-10T00:37:00Z"),
      );
      expect(missed).toEqual([]);
    });
    await named("ignores disabled, deleted, and non-runnable entries", async () => {
      const from = new Date("2026-12-10T00:22:00Z");
      const to = new Date("2026-12-10T00:37:00Z");
      const disabled = routine();
      disabled.enabled = false;
      const deleted = routine();
      deleted.deletedAt = deleted.updatedAt;
      const notRunnable = routine();
      notRunnable.runnable = false;
      expect(missedOccurrences(disabled, from, to)).toEqual([]);
      expect(missedOccurrences(deleted, from, to)).toEqual([]);
      expect(missedOccurrences(notRunnable, from, to)).toEqual([]);
    });
    await named("respects startsAt and endsOn", async () => {
      const from = new Date("2026-12-10T00:22:00Z");
      const to = new Date("2026-12-10T00:37:00Z");
      const tooEarly = routine("30 8 * * *", { startsAt: "2026-12-11T00:00:00.000Z" });
      expect(missedOccurrences(tooEarly, from, to)).toEqual([]);
      const ended = routine("30 8 * * *", { endsOn: "2026-12-09" });
      expect(missedOccurrences(ended, from, to)).toEqual([]);
    });
  });

  it("caps the scan at the lookback window", () => {
    const entry = routine();
    const now = new Date("2026-12-12T00:37:00Z");
    const missed = missedOccurrences(entry, new Date("2026-12-01T00:00:00Z"), now);
    // Only the last 24h is scanned: 12-11 08:30 is already outside it.
    expect(missed).toEqual(["2026-12-12T08:30"]);
  });

  it("records a repeated local minute once across a DST fall-back", () => {
    const entry = routine("30 1 * * *", { timeZone: "America/New_York", startsAt: "2026-10-01T00:00:00.000Z" });
    // 2026-11-01 is the US fall-back: 01:30 local happens twice (05:30Z and
    // 06:30Z); the occurrence key names the local minute, so it is one entry.
    const missed = missedOccurrences(
      entry,
      new Date("2026-11-01T05:00:00Z"),
      new Date("2026-11-01T07:00:00Z"),
    );
    expect(missed).toEqual(["2026-11-01T01:30"]);
  });
});

describe("heartbeat file", () => {
  it("round-trips through the state dir and tolerates a missing or torn file", async () => {
    const path = schedulerHeartbeatFile(join(testHome, "state"));
    expect(readSchedulerHeartbeat(path)).toBeNull();

    await writeSchedulerHeartbeat({ at: 1234, pid: 42 }, path);
    expect(readSchedulerHeartbeat(path)).toEqual({ at: 1234, pid: 42 });

    const torn = join(testHome, "torn.json");
    writeFileSync(torn, '{"at": 12');
    expect(readSchedulerHeartbeat(torn)).toBeNull();
    writeFileSync(torn, '{"at": 12}');
    expect(readSchedulerHeartbeat(torn)).toBeNull();
  });
});

describe("formatMissedNote", () => {
  it("the note names the occurrence, the gap, the reason and the manual way out", async () => {
    await named("names the occurrence, the gap, the reason, and the manual escape hatch", async () => {
      const entry = routine();
      const note = formatMissedNote(
        entry,
        ["2026-12-11T08:30"],
        { at: Date.parse("2026-12-11T00:22:00Z"), pid: process.pid },
        new Date("2026-12-11T00:37:00Z"),
      );
      expect(note).toContain("Missed occurrence(s): 2026-12-11T08:30");
      expect(note).toContain('Cron "30 8 * * *" (Asia/Taipei)');
      expect(note).toContain("likely asleep");
      expect(note).toContain(`use-code-cli schedulers ${entry.id}`);
    });
    await named("reports a server restart when the previous tick came from another process", async () => {
      const note = formatMissedNote(
        routine(),
        ["2026-12-11T08:30"],
        { at: Date.parse("2026-12-11T00:22:00Z"), pid: process.pid + 1 },
        new Date("2026-12-11T00:37:00Z"),
      );
      expect(note).toContain("server was restarted");
    });
  });
});
