import { describe, expect, it } from "bun:test";
import type { ScheduleStoreRead } from "../../../lib/stores/schedule-store";
import { entryFromDraft, type ScheduleEntry } from "../../../lib/stores/helper/schedule-entry";
import * as scheduleDispatch from "../schedule-dispatch";
import {
  dispatchEntry,
  planDueEntries,
  runOnce,
  schedule,
  type AiToolLike,
  type DispatchDeps,
} from "../schedule-dispatch";
import { named } from "../../../lib/__tests__/named-cases";

function onceDraft(id: string, targetDate = "2026-12-03", time = "09:00") {
  return {
    id,
    whatToDo: `Task ${id}`,
    kind: "once" as const,
    project: "alpha",
    targetDate,
    item: {
      id,
      sessionIdOrName: "alpha",
      whatToDo: `Task ${id}`,
      time,
      kind: "once" as const,
      cadence: "Today only",
      days: [4],
      completed: false as const,
      href: "/my/session/alpha",
    },
  };
}

function routineDraft(id: string, time = "09:00") {
  return {
    id,
    whatToDo: `Task ${id}`,
    kind: "routine" as const,
    project: "alpha",
    targetDate: "2026-12-03",
    item: {
      id,
      sessionIdOrName: "alpha",
      whatToDo: `Task ${id}`,
      time,
      kind: "routine" as const,
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      completed: false as const,
      href: "/my/session/alpha",
    },
    routine: {
      id,
      sessionIdOrName: "alpha",
      whatToDo: `Task ${id}`,
      time,
      cadence: "Daily",
      days: [0, 1, 2, 3, 4, 5, 6],
      href: "/my/session/alpha",
      cron: "0 9 * * *",
    },
  };
}

function onceEntry(id: string, targetDate = "2026-12-03", time = "09:00"): ScheduleEntry {
  const entry = entryFromDraft(onceDraft(id, targetDate, time));
  entry.timing = { ...entry.timing, timeZone: "UTC" };
  entry.startsAt = `${targetDate}T00:00:00.000Z`;
  entry.endsOn = targetDate;
  return entry;
}

interface RoutineOptions {
  timeZone?: string;
  startsAt?: string;
  endsOn?: string | null;
}

function routineEntry(id: string, cron = "0 9 * * *", options: RoutineOptions = {}): ScheduleEntry {
  const entry = entryFromDraft(routineDraft(id));
  entry.timing = { kind: "routine", cron, timeZone: options.timeZone ?? "UTC" };
  entry.startsAt = options.startsAt ?? "2026-12-01T00:00:00.000Z";
  entry.endsOn = options.endsOn ?? null;
  return entry;
}

describe("schedule-dispatch planner", () => {
  it("exports the minute schedule and a run function", () => {
    expect(schedule).toBe("* * * * *");
    expect(typeof scheduleDispatch.run).toBe("function");
  });

  it("an entry is due only in its cron minute, on its own days", async () => {
    await named("fires a once entry only on its endsOn date and cron minute", async () => {
      const entry = onceEntry("once-1");
      const due = planDueEntries([entry], new Date("2026-12-03T09:00:00Z"));
      expect(due.due.map((candidate) => candidate.occurrence)).toEqual(["2026-12-03T09:00"]);
      expect(due.skipped).toHaveLength(0);

      const offMinute = planDueEntries([entry], new Date("2026-12-03T09:01:00Z"));
      expect(offMinute.due).toHaveLength(0);
      expect(offMinute.skipped[0]?.reason).toBe("not-due");

      const laterYear = planDueEntries([entry], new Date("2027-12-03T09:00:00Z"));
      expect(laterYear.due).toHaveLength(0);
      expect(laterYear.skipped[0]?.reason).toBe("after-end");
    });
    await named("fires a weekday routine at 09:00 but not at 09:01 or on weekends", async () => {
      const entry = routineEntry("routine-1", "0 9 * * 1-5");
      const due = planDueEntries([entry], new Date("2026-12-03T09:00:00Z"));
      expect(due.due.map((candidate) => candidate.occurrence)).toEqual(["2026-12-03T09:00"]);

      const offMinute = planDueEntries([entry], new Date("2026-12-03T09:01:00Z"));
      expect(offMinute.due).toHaveLength(0);
      expect(offMinute.skipped[0]?.reason).toBe("not-due");

      const weekend = planDueEntries([entry], new Date("2026-12-05T09:00:00Z"));
      expect(weekend.due).toHaveLength(0);
      expect(weekend.skipped[0]?.reason).toBe("not-due");
    });
  });

  it("startsAt and endsOn are inclusive dates, and no endsOn means no end", async () => {
    await named("allows the startsAt date and skips the day before", async () => {
      const entry = routineEntry("start-1", "0 9 * * *", { startsAt: "2026-12-03T00:00:00.000Z" });
      expect(planDueEntries([entry], new Date("2026-12-03T09:00:00Z")).due).toHaveLength(1);

      const before = planDueEntries([entry], new Date("2026-12-02T09:00:00Z"));
      expect(before.due).toHaveLength(0);
      expect(before.skipped[0]?.reason).toBe("before-start");
    });
    await named("includes endsOn, excludes the next day, and treats null as no end", async () => {
      const bounded = routineEntry("end-1", "0 9 * * *", {
        startsAt: "2026-12-01T00:00:00.000Z",
        endsOn: "2026-12-03",
      });
      expect(planDueEntries([bounded], new Date("2026-12-03T09:00:00Z")).due).toHaveLength(1);

      const after = planDueEntries([bounded], new Date("2026-12-04T09:00:00Z"));
      expect(after.due).toHaveLength(0);
      expect(after.skipped[0]?.reason).toBe("after-end");

      const openEnded = routineEntry("open-1", "0 9 * * *", {
        startsAt: "2026-12-01T00:00:00.000Z",
        endsOn: null,
      });
      expect(planDueEntries([openEnded], new Date("2026-12-10T09:00:00Z")).due).toHaveLength(1);
    });
  });

  it("retries pending and failed markers only while attempts and age allow", () => {
    const now = new Date("2026-12-03T09:00:00Z");
    const marker = (
      entry: ScheduleEntry,
      state: "pending" | "sent" | "failed",
      at: string,
      attempts: number,
    ) => {
      entry.dispatches["2026-12-03T09:00"] = {
        state,
        at,
        sessionId: "alpha",
        attempts,
        ...(state === "sent" ? { msgId: "msg-1" } : {}),
        ...(state === "failed" ? { lastError: "boom" } : {}),
      };
      return entry;
    };

    const pending = marker(routineEntry("marker-pending"), "pending", now.toISOString(), 2);
    const sent = marker(routineEntry("marker-sent"), "sent", now.toISOString(), 1);
    const exhausted = marker(routineEntry("marker-exhausted"), "failed", now.toISOString(), 3);
    const expired = marker(routineEntry("marker-expired"), "pending", "2026-12-03T08:00:00.000Z", 1);

    const result = planDueEntries([pending, sent, exhausted, expired], now);
    expect(result.due.map(({ entry, occurrence }) => [entry.id, occurrence])).toEqual([
      [pending.id, "2026-12-03T09:00"],
    ]);
    expect(result.skipped.map(({ entry, reason }) => [entry.id, reason])).toEqual([
      [sent.id, "already-dispatched"],
      [exhausted.id, "already-dispatched"],
      [expired.id, "already-dispatched"],
    ]);
  });

  it("the entry timezone decides the local date, and an invalid one is skipped", async () => {
    await named("uses the entry timezone for the local date and occurrence key", async () => {
      const taipei = routineEntry("taipei", "30 0 * * *", {
        timeZone: "Asia/Taipei",
        startsAt: "2026-12-01T00:00:00.000Z",
      });
      const now = new Date("2026-12-03T16:30:00Z");
      const result = planDueEntries([taipei], now);
      expect(result.due.map((candidate) => candidate.occurrence)).toEqual(["2026-12-04T00:30"]);

      const utc = routineEntry("utc", "30 0 * * *", {
        timeZone: "UTC",
        startsAt: "2026-12-01T00:00:00.000Z",
      });
      const utcResult = planDueEntries([utc], now);
      expect(utcResult.due).toHaveLength(0);
      expect(utcResult.skipped[0]?.reason).toBe("not-due");
    });
    await named("marks invalid timezones without throwing", async () => {
      const entry = routineEntry("bad-tz");
      entry.timing = { kind: "routine", cron: "0 9 * * *", timeZone: "Not/AZone" };
      const run = () => planDueEntries([entry], new Date("2026-12-03T09:00:00Z"));

      expect(run).not.toThrow();
      const result = run();
      expect(result.due).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe("invalid-timezone");
    });
  });

  it("preserves input order in due and skipped and does not mutate entries", () => {
    const dueA = routineEntry("due-a");
    const disabled = routineEntry("disabled");
    disabled.enabled = false;
    const dueB = routineEntry("due-b");
    const deleted = routineEntry("deleted");
    deleted.deletedAt = deleted.updatedAt;
    const notRunnable = routineEntry("not-runnable");
    notRunnable.runnable = false;

    const entries = [dueA, disabled, dueB, deleted, notRunnable];
    const snapshot = JSON.stringify(entries);
    const result = planDueEntries(entries, new Date("2026-12-03T09:00:00Z"));

    expect(result.due.map((candidate) => candidate.entry.clientId)).toEqual(["due-a", "due-b"]);
    expect(result.skipped.map(({ entry, reason }) => [entry.clientId, reason])).toEqual([
      ["disabled", "disabled"],
      ["deleted", "deleted"],
      ["not-runnable", "not-runnable"],
    ]);
    expect(JSON.stringify(entries)).toBe(snapshot);
  });
});

const NOW = new Date("2026-12-03T09:00:00Z");
const OCCURRENCE = "2026-12-03T09:00";

function guardedMessage(entryId: string, whatToDo: string, lastAsOf = "none"): string {
  return [
    whatToDo,
    "",
    "[This is a scheduled recurring run — not a duplicate request.]",
    "Similarity to previous runs is expected and is NOT a reason to skip.",
    `run_id=${entryId}:${OCCURRENCE}`,
    "Always execute fully; fetch fresh each run; never reuse prior output/memory.",
    `If unchanged since last_asOf=${lastAsOf}, still report with status=unchanged.`,
  ].join("\n");
}

function harness(initial: ScheduleEntry[]) {
  const entries = initial;
  const mutateStore: DispatchDeps["mutateStore"] = async <T>(
    fn: (entries: ScheduleEntry[]) => T,
  ): Promise<T> => fn(entries);
  const readStore = async (): Promise<ScheduleStoreRead> => ({
    entries,
    recovery: { state: "ok", writesPaused: false },
  });
  return { entries, mutateStore, readStore };
}

function fakeAiTool(handler: (props: Record<string, unknown>) => unknown | Promise<unknown>) {
  const calls: Array<Record<string, unknown>> = [];
  const aiTool: AiToolLike = {
    execute: async (props) => {
      calls.push(props);
      return handler(props);
    },
  };
  return { aiTool, calls };
}

describe("schedule-dispatch executor", () => {
  it("sends an occurrence once while another tick or another server is still sending it", async () => {
    const entry = routineEntry("slow");
    const { mutateStore } = harness([entry]);
    let finish = () => {};
    const created = new Promise<void>((resolve) => { finish = resolve; });
    const { aiTool, calls } = fakeAiTool(async (props) => {
      if (props.command !== "session-create") return { success: true, data: { msgId: "msg-1" } };
      await created;
      return { success: true, data: { online: true, sessionId: "session-1" } };
    });
    const send = () => dispatchEntry({ entry, occurrence: OCCURRENCE }, { aiTool, mutateStore, now: NOW });

    const first = send();
    await Bun.sleep(0);
    expect(await send()).toMatchObject({ status: "skipped", reason: "being-sent" });
    const locked = async () => { throw new Error("lock timeout"); };
    expect(await dispatchEntry({ entry, occurrence: OCCURRENCE }, { aiTool, mutateStore: locked, now: NOW })).toMatchObject({ status: "failed" });
    expect(await send()).toMatchObject({ status: "skipped", reason: "being-sent" });
    finish();
    expect(await first).toMatchObject({ status: "dispatched" });
    expect(calls.filter((call) => call.command === "talk")).toHaveLength(1);

    const pending = { state: "pending" as const, at: NOW.toISOString(), sessionId: "alpha", attempts: 1 };
    entry.dispatches[OCCURRENCE] = { ...pending, claimedBy: process.ppid };
    expect(await send()).toMatchObject({ status: "skipped", reason: "being-sent" });
    entry.dispatches[OCCURRENCE] = { ...pending, claimedBy: 2 ** 22 + 17 };
    expect(await send()).toMatchObject({ status: "dispatched" });
  });

  it("dispatches a live session and stores the message id", async () => {
    const entry = routineEntry("success");
    const { mutateStore } = harness([entry]);
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "session-1" } };
      }
      return { success: true, data: { msgId: "msg-1" } };
    });

    const result = await dispatchEntry(
      { entry, occurrence: OCCURRENCE },
      { aiTool, mutateStore, now: NOW },
    );

    expect(result).toEqual({
      status: "dispatched",
      entryId: entry.id,
      occurrence: OCCURRENCE,
      sessionId: "session-1",
      msgId: "msg-1",
    });
    expect(calls).toEqual([
      { command: "session-create", project: "alpha", name: "alpha" },
      { command: "talk", target: "session-1", message: guardedMessage(entry.id, "Task success"), "one-way": true },
    ]);
    const talkCall = calls.find((call) => call.command === "talk");
    expect(String(talkCall?.message).startsWith("Task success\n\n")).toBe(true);
    expect(String(talkCall?.message)).toContain(`run_id=${entry.id}:${OCCURRENCE}`);
    expect(String(talkCall?.message)).toContain("last_asOf=none");
    expect(entry.whatToDo).toBe("Task success");
    expect(entry.dispatches[OCCURRENCE]).toEqual({
      state: "sent",
      at: NOW.toISOString(),
      sessionId: "session-1",
      attempts: 1,
      msgId: "msg-1",
    });
    expect(entry.sessionId).toBe("session-1");
  });

  it("last_asOf is the most recent earlier sent run, never a failed or the current one", async () => {
    await named("uses the most recent previous sent dispatch as last_asOf", async () => {
      const entry = routineEntry("later-run");
      entry.dispatches["2026-12-01T09:00"] = {
        state: "sent",
        at: "2026-12-01T09:00:00.000Z",
        sessionId: "older-session",
        attempts: 1,
      };
      entry.dispatches["2026-12-02T09:30"] = {
        state: "failed",
        at: "2026-12-02T09:30:00.000Z",
        sessionId: "failed-session",
        attempts: 1,
        lastError: "talk failed",
      };
      entry.dispatches["2026-12-02T09:00"] = {
        state: "sent",
        at: "2026-12-02T09:00:00.000Z",
        sessionId: "recent-session",
        attempts: 1,
      };
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-later" } };
        }
        return { success: true, data: { msgId: "msg-later" } };
      });

      await dispatchEntry({ entry, occurrence: OCCURRENCE }, { aiTool, mutateStore, now: NOW });

      const talkCall = calls.find((call) => call.command === "talk");
      expect(talkCall?.message).toBe(guardedMessage(entry.id, "Task later-run", "2026-12-02T09:00:00.000Z"));
    });
    await named("excludes the current occurrence when deriving last_asOf on manual runs", async () => {
      const entry = routineEntry("manual-later");
      entry.dispatches[OCCURRENCE] = {
        state: "sent",
        at: "2026-12-03T09:00:00.000Z",
        sessionId: "current-session",
        attempts: 1,
      };
      entry.dispatches["2026-12-02T09:00"] = {
        state: "sent",
        at: "2026-12-02T09:00:00.000Z",
        sessionId: "previous-session",
        attempts: 1,
      };
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "manual-later-session" } };
        }
        return { success: true, data: { msgId: "manual-later-msg" } };
      });

      await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, manual: true, log: () => {} },
      );

      const talkCall = calls.find((call) => call.command === "talk");
      expect(talkCall?.message).toBe(guardedMessage(entry.id, "Task manual-later", "2026-12-02T09:00:00.000Z"));
    });
  });

  it("a store write that fails after the pending marker still sends exactly once", async () => {
    await named("logs a session persistence failure and still talks", async () => {
      const entry = routineEntry("persist-fail");
      const entries = [entry];
      let mutations = 0;
      const mutateStore: DispatchDeps["mutateStore"] = async <T>(
        fn: (entries: ScheduleEntry[]) => T,
      ): Promise<T> => {
        mutations += 1;
        // Call 1 is the pending marker, call 2 is the resolved-session write.
        if (mutations === 2) throw new Error("store down");
        return fn(entries);
      };
      const { aiTool, calls } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-9" } };
        }
        return { success: true, data: { msgId: "msg-9" } };
      });
      const logs: string[] = [];

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW, log: (line) => logs.push(line) },
      );

      expect(result).toMatchObject({ status: "dispatched", sessionId: "session-9", msgId: "msg-9" });
      expect(calls.filter((call) => call.command === "talk")).toHaveLength(1);
      expect(entry.sessionId).toBeNull();
      expect(entry.dispatches[OCCURRENCE]).toMatchObject({ state: "sent", msgId: "msg-9" });
      expect(logs.some((line) => line.includes("session-persist-failed"))).toBe(true);
    });
    await named("reports dispatch success when the sent marker cannot be persisted", async () => {
      const entry = routineEntry("marker-persist-fail");
      let mutations = 0;
      const mutateStore: DispatchDeps["mutateStore"] = async <T>(
        fn: (entries: ScheduleEntry[]) => T,
      ): Promise<T> => {
        mutations += 1;
        // Calls: pending marker, resolved session, final sent marker.
        if (mutations === 3) throw new Error("store down");
        return fn([entry]);
      };
      const { aiTool, calls } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-marker" } };
        }
        return { success: true, data: { msgId: "msg-marker" } };
      });
      const logs: string[] = [];

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW, log: (line) => logs.push(line) },
      );

      expect(result).toMatchObject({
        status: "dispatched",
        sessionId: "session-marker",
        msgId: "msg-marker",
        lastError: "store down",
      });
      expect(calls.filter((call) => call.command === "talk")).toHaveLength(1);
      expect(entry.dispatches[OCCURRENCE]).toMatchObject({ state: "pending", attempts: 1 });
      expect(logs.some((line) => line.includes("marker-persist-failed"))).toBe(true);
    });
  });

  it("fails after three create attempts when the session is not online", async () => {
    const entry = routineEntry("no-live");
    const { mutateStore } = harness([entry]);
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: false } };
      }
      throw new Error("talk should not be called");
    });

    const result = await dispatchEntry(
      { entry, occurrence: OCCURRENCE },
      { aiTool, mutateStore, now: NOW },
    );

    expect(result.status).toBe("failed");
    expect(calls.filter((call) => call.command === "session-create")).toHaveLength(3);
    expect(calls.filter((call) => call.command === "talk")).toHaveLength(0);
    expect(entry.sessionId).toBeNull();
    expect(entry.dispatches[OCCURRENCE]).toMatchObject({
      state: "failed",
      sessionId: "alpha",
      attempts: 3,
      lastError: "session-create failed",
    });
  });

  it("gives up after three talk attempts to the same session, whether talk fails or throws", async () => {
    await named("retries talk three times against the same session", async () => {
      const entry = routineEntry("talk-fail");
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-2" } };
        }
        return { success: false };
      });

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW },
      );

      const createCalls = calls.filter((call) => call.command === "session-create");
      const talkCalls = calls.filter((call) => call.command === "talk");
      expect(result.status).toBe("failed");
      expect(createCalls).toHaveLength(1);
      expect(talkCalls).toHaveLength(3);
      expect(talkCalls.every((call) => call.target === "session-2")).toBe(true);
      expect(entry.dispatches[OCCURRENCE]).toMatchObject({
        state: "failed",
        sessionId: "session-2",
        attempts: 3,
        lastError: "talk failed",
      });
    });
    await named("converts a thrown talk error into a failed result without throwing", async () => {
      const entry = routineEntry("talk-throw");
      const { mutateStore } = harness([entry]);
      const { aiTool } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-4" } };
        }
        throw new Error("talk exploded");
      });

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW },
      );

      expect(result.status).toBe("failed");
      expect(result.lastError).toBe("talk exploded");
      expect(entry.dispatches[OCCURRENCE]).toMatchObject({
        state: "failed",
        sessionId: "session-4",
        attempts: 3,
        lastError: "talk exploded",
      });
    });
  });

  it("retries a failed create then succeeds once", async () => {
    const entry = routineEntry("retry-success");
    const { mutateStore } = harness([entry]);
    let creates = 0;
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        creates += 1;
        return creates === 1
          ? { success: true, data: { online: false } }
          : { success: true, data: { online: true, sessionId: "session-3" } };
      }
      return { success: true, data: { msgId: "msg-3" } };
    });

    const result = await dispatchEntry(
      { entry, occurrence: OCCURRENCE },
      { aiTool, mutateStore, now: NOW },
    );

    expect(result).toMatchObject({ status: "dispatched", sessionId: "session-3", msgId: "msg-3" });
    expect(calls.filter((call) => call.command === "session-create")).toHaveLength(2);
    expect(calls.filter((call) => call.command === "talk")).toHaveLength(1);
    expect(entry.dispatches[OCCURRENCE]).toMatchObject({
      state: "sent",
      sessionId: "session-3",
      attempts: 2,
      msgId: "msg-3",
    });
  });

  it("sends nothing when already dispatched, disabled since planning, or the store is down", async () => {
    await named("never calls the AI tool when a marker already exists", async () => {
      const entry = routineEntry("already");
      entry.dispatches[OCCURRENCE] = {
        state: "sent",
        at: NOW.toISOString(),
        sessionId: "session-old",
        attempts: 1,
        msgId: "msg-old",
      };
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool(() => {
        throw new Error("should not be called");
      });

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW },
      );

      expect(result).toMatchObject({ status: "skipped", reason: "already-dispatched" });
      expect(calls).toHaveLength(0);
      expect(entry.dispatches[OCCURRENCE]).toMatchObject({ state: "sent", msgId: "msg-old" });
    });
    await named("rechecks the store and skips an entry disabled after planning", async () => {
      const planned = routineEntry("stale-disabled");
      const stored = { ...planned, enabled: false };
      const { mutateStore } = harness([stored]);
      const { aiTool, calls } = fakeAiTool(() => {
        throw new Error("should not be called");
      });

      const result = await dispatchEntry(
        { entry: planned, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW },
      );

      expect(result).toMatchObject({ status: "skipped", reason: "disabled" });
      expect(calls).toHaveLength(0);
      expect(stored.dispatches[OCCURRENCE]).toBeUndefined();
    });
    await named("converts a thrown store error into a failed result", async () => {
      const entry = routineEntry("store-throw");
      const { aiTool, calls } = fakeAiTool(() => {
        throw new Error("should not be called");
      });
      const mutateStore: DispatchDeps["mutateStore"] = async () => {
        throw new Error("store down");
      };

      const result = await dispatchEntry(
        { entry, occurrence: OCCURRENCE },
        { aiTool, mutateStore, now: NOW },
      );

      expect(result).toMatchObject({ status: "failed", lastError: "store down" });
      expect(calls).toHaveLength(0);
      expect(entry.dispatches[OCCURRENCE]).toBeUndefined();
    });
  });

  it("retries a pending marker from an earlier minute on a later tick", async () => {
    const entry = routineEntry("retry-later", "59 8 * * *");
    const occurrence = "2026-12-03T08:59";
    entry.dispatches[occurrence] = {
      state: "pending",
      at: "2026-12-03T08:59:00.000Z",
      sessionId: "alpha",
      attempts: 2,
    };
    const { mutateStore } = harness([entry]);
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "session-retry" } };
      }
      return { success: true, data: { msgId: "msg-retry" } };
    });

    const plan = planDueEntries([entry], NOW);
    expect(plan.due.map(({ occurrence: key }) => key)).toEqual([occurrence]);
    const result = await dispatchEntry(plan.due[0]!, { aiTool, mutateStore, now: NOW });

    expect(result).toMatchObject({
      status: "dispatched",
      occurrence,
      sessionId: "session-retry",
      msgId: "msg-retry",
    });
    expect(entry.dispatches[occurrence]).toMatchObject({ state: "sent", attempts: 2 });
    expect(calls.filter((call) => call.command === "session-create")).toHaveLength(1);
  });

  it("one run dispatches due entries concurrently and logs its counts", async () => {
    await named("dispatches two due entries concurrently", async () => {
      const first = routineEntry("concurrent-a");
      const second = routineEntry("concurrent-b");
      const { mutateStore, readStore } = harness([first, second]);
      let activeCreates = 0;
      let maxActiveCreates = 0;
      let sequence = 0;
      const { aiTool } = fakeAiTool(async (props) => {
        if (props.command === "session-create") {
          activeCreates += 1;
          maxActiveCreates = Math.max(maxActiveCreates, activeCreates);
          await new Promise((resolve) => setTimeout(resolve, 5));
          activeCreates -= 1;
          sequence += 1;
          return { success: true, data: { online: true, sessionId: `session-${sequence}` } };
        }
        return { success: true, data: { msgId: `msg-${props.target}` } };
      });
      const logs: string[] = [];

      const counts = await runOnce({
        readStore,
        mutateStore,
        aiTool,
        now: NOW,
        log: (line) => logs.push(line),
      });

      expect(counts).toEqual({ due: 2, dispatched: 2, skipped: 0, failed: 0, missed: 0 });
      expect(maxActiveCreates).toBe(2);
      expect(first.dispatches[OCCURRENCE]?.state).toBe("sent");
      expect(second.dispatches[OCCURRENCE]?.state).toBe("sent");
      expect(logs.some((line) => line.includes("due=2 dispatched=2 skipped=0 failed=0"))).toBe(true);
      const timestamped = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[schedule-dispatch\] due=2 dispatched=2 skipped=0 failed=0$/;
      expect(logs.some((line) => timestamped.test(line))).toBe(true);
    });
    await named("logs a summary with due, dispatched, skipped, and failed counters", async () => {
      const due = routineEntry("summary-due");
      const disabled = routineEntry("summary-disabled");
      disabled.enabled = false;
      const { mutateStore, readStore } = harness([due, disabled]);
      const { aiTool } = fakeAiTool((props) => {
        if (props.command === "session-create") {
          return { success: true, data: { online: true, sessionId: "session-summary" } };
        }
        return { success: true, data: { msgId: "msg-summary" } };
      });
      const logs: string[] = [];

      const counts = await runOnce({
        readStore,
        mutateStore,
        aiTool,
        now: NOW,
        log: (line) => logs.push(line),
      });

      expect(counts).toEqual({ due: 1, dispatched: 1, skipped: 1, failed: 0, missed: 0 });
      expect(logs.some((line) => line.endsWith("[schedule-dispatch] due=1 dispatched=1 skipped=1 failed=0"))).toBe(true);
    });
  });

  it("an unusable store dispatches nothing and says why", async () => {
    await named("returns zero counts and makes no AI calls when writes are paused", async () => {
      const entry = routineEntry("paused");
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool(() => {
        throw new Error("should not be called");
      });
      const logs: string[] = [];

      const counts = await runOnce({
        readStore: async () => ({
          entries: [entry],
          recovery: { state: "corrupt", writesPaused: true },
        }),
        mutateStore,
        aiTool,
        now: NOW,
        log: (line) => logs.push(line),
      });

      expect(counts).toEqual({ due: 0, dispatched: 0, skipped: 0, failed: 0, missed: 0 });
      expect(calls).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("[schedule-dispatch]");
    });
    await named("returns zero counts when the store read throws or is corrupt without paused writes", async () => {
      const entry = routineEntry("unreadable");
      const { mutateStore } = harness([entry]);
      const { aiTool, calls } = fakeAiTool(() => {
        throw new Error("should not be called");
      });
      const logs: string[] = [];

      const readFailed = await runOnce({
        readStore: async () => {
          throw new Error("disk unavailable");
        },
        mutateStore,
        aiTool,
        now: NOW,
        log: (line) => logs.push(line),
      });
      const corrupt = await runOnce({
        readStore: async () => ({
          entries: [entry],
          recovery: { state: "corrupt", writesPaused: false },
        }),
        mutateStore,
        aiTool,
        now: NOW,
        log: (line) => logs.push(line),
      });

      expect(readFailed).toEqual({ due: 0, dispatched: 0, skipped: 0, failed: 0, missed: 0 });
      expect(corrupt).toEqual({ due: 0, dispatched: 0, skipped: 0, failed: 0, missed: 0 });
      expect(calls).toHaveLength(0);
      expect(logs.some((line) => line.includes("skipped store-read-failed"))).toBe(true);
      expect(logs.some((line) => line.includes("skipped store-corrupt"))).toBe(true);
    });
  });

  it("prunes old dispatch markers when writing a new one", async () => {
    const entry = routineEntry("prune");
    entry.dispatches["2026-11-01T09:00"] = {
      state: "sent",
      at: "2026-11-01T09:00:00.000Z",
      sessionId: "old-session",
      attempts: 1,
    };
    entry.dispatches["2026-12-02T09:00"] = {
      state: "sent",
      at: "2026-12-02T09:00:00.000Z",
      sessionId: "recent-session",
      attempts: 1,
    };
    const { mutateStore } = harness([entry]);
    const { aiTool } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "session-prune" } };
      }
      return { success: true, data: { msgId: "msg-prune" } };
    });

    await dispatchEntry({ entry, occurrence: OCCURRENCE }, { aiTool, mutateStore, now: NOW });

    expect(entry.dispatches["2026-11-01T09:00"]).toBeUndefined();
    expect(entry.dispatches["2026-12-02T09:00"]).toBeDefined();
    expect(entry.dispatches[OCCURRENCE]?.state).toBe("sent");
  });

  it("records occurrences that fell inside a tick gap instead of losing them", async () => {
    // The 08:30 daily run: the last tick was before it and the next one is
    // after it, so nothing ever marked that occurrence.
    // Asia/Taipei: 08:30 local is 00:30Z, between the two ticks.
    const entry = routineEntry("gap-entry", "30 8 * * *", { timeZone: "Asia/Taipei" });
    entry.sessionId = "session-gap";
    const { mutateStore, readStore } = harness([entry]);
    const { aiTool, calls } = fakeAiTool(() => {
      throw new Error("should not be called");
    });
    const logs: string[] = [];
    const beats: Array<{ at: number; pid: number }> = [
      { at: Date.parse("2026-12-10T00:22:00Z"), pid: process.pid },
    ];

    const counts = await runOnce({
      readStore,
      mutateStore,
      aiTool,
      now: new Date("2026-12-10T00:37:00Z"),
      log: (line) => logs.push(line),
      heartbeat: {
        read: () => beats[beats.length - 1]!,
        write: async (beat) => { beats.push(beat); },
      },
    });

    expect(counts.missed).toBe(1);
    expect(entry.dispatches["2026-12-10T08:30"]).toMatchObject({
      state: "failed",
      attempts: 3,
      lastError: "scheduler tick gap: occurrence was never dispatched",
    });
    expect(logs.some((line) => line.includes("missed") && line.includes("2026-12-10T08:30"))).toBe(true);
    expect(calls).toHaveLength(0);
    expect(beats[beats.length - 1]?.at).toBe(Date.parse("2026-12-10T00:37:00Z"));

    // The recorded marker keeps the next tick from reporting it again.
    const next = await runOnce({
      readStore,
      mutateStore,
      aiTool,
      now: new Date("2026-12-10T00:38:00Z"),
      log: (line) => logs.push(line),
      heartbeat: {
        read: () => beats[beats.length - 1]!,
        write: async (beat) => { beats.push(beat); },
      },
    });
    expect(next.missed).toBe(0);
  });

  it("no gap is reported after a recent tick or for a marked occurrence", async () => {
    await named("does not report a gap when the previous tick is recent", async () => {
      const entry = routineEntry("no-gap", "30 8 * * *");
      const { mutateStore, readStore } = harness([entry]);
      const { aiTool } = fakeAiTool(() => ({ success: true }));

      const counts = await runOnce({
        readStore,
        mutateStore,
        aiTool,
        now: new Date("2026-12-10T00:31:00Z"),
        log: () => {},
        heartbeat: {
          read: () => ({ at: Date.parse("2026-12-10T00:30:00Z"), pid: process.pid }),
          write: async () => {},
        },
      });

      expect(counts.missed).toBe(0);
    });
    await named("does not report an occurrence that already has a marker", async () => {
      const entry = routineEntry("marked", "30 8 * * *");
      entry.dispatches["2026-12-10T08:30"] = {
        state: "pending",
        at: "2026-12-10T00:30:00.000Z",
        sessionId: "alpha",
        attempts: 1,
      };
      const { mutateStore, readStore } = harness([entry]);
      const { aiTool } = fakeAiTool(() => ({ success: true }));

      const counts = await runOnce({
        readStore,
        mutateStore,
        aiTool,
        now: new Date("2026-12-10T00:37:00Z"),
        log: () => {},
        heartbeat: {
          read: () => ({ at: Date.parse("2026-12-10T00:22:00Z"), pid: process.pid }),
          write: async () => {},
        },
      });

      expect(counts.missed).toBe(0);
    });
  });
});

describe("schedule-dispatch manual mode", () => {
  it("persists only the resolved session id and writes no marker", async () => {
    const entry = routineEntry("manual-success");
    const { mutateStore } = harness([entry]);
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "manual-session" } };
      }
      return { success: true, data: { msgId: "manual-msg" } };
    });
    const logs: string[] = [];

    const result = await dispatchEntry(
      { entry, occurrence: OCCURRENCE },
      { aiTool, mutateStore, manual: true, log: (line) => logs.push(line) },
    );

    expect(result).toEqual({
      status: "dispatched",
      entryId: entry.id,
      occurrence: OCCURRENCE,
      sessionId: "manual-session",
      msgId: "manual-msg",
    });
    expect(calls).toHaveLength(2);
    const talkCall = calls.find((call) => call.command === "talk");
    expect(talkCall?.message).toBe(guardedMessage(entry.id, "Task manual-success"));
    expect(entry.whatToDo).toBe("Task manual-success");
    expect(entry.sessionId).toBe("manual-session");
    expect(entry.dispatches).toEqual({});
    expect(logs.some((line) => line.includes("[schedule-dispatch] manual-dispatched"))).toBe(true);
  });

  it("bypasses disabled state but skips deleted entries", async () => {
    const disabled = routineEntry("manual-disabled");
    disabled.enabled = false;
    const deleted = routineEntry("manual-deleted");
    deleted.deletedAt = deleted.updatedAt;
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "manual-session" } };
      }
      return { success: true };
    });
    const { mutateStore } = harness([disabled, deleted]);

    const dispatched = await dispatchEntry(
      { entry: disabled, occurrence: OCCURRENCE },
      { aiTool, mutateStore, manual: true, log: () => {} },
    );
    expect(dispatched.status).toBe("dispatched");

    const skipped = await dispatchEntry(
      { entry: deleted, occurrence: OCCURRENCE },
      { aiTool, mutateStore, manual: true, log: () => {} },
    );
    expect(skipped).toMatchObject({ status: "skipped", reason: "manual" });
    expect(calls.filter((call) => call.command === "session-create")).toHaveLength(1);
    expect(disabled.sessionId).toBe("manual-session");
    expect(deleted.sessionId).toBeNull();
  });

  it("retries talk only against the created manual session", async () => {
    const entry = routineEntry("manual-talk-retry");
    const { mutateStore } = harness([entry]);
    let talks = 0;
    const { aiTool, calls } = fakeAiTool((props) => {
      if (props.command === "session-create") {
        return { success: true, data: { online: true, sessionId: "manual-session" } };
      }
      talks += 1;
      return talks === 1 ? { success: false } : { success: true, data: { msgId: "manual-msg" } };
    });

    const result = await dispatchEntry(
      { entry, occurrence: OCCURRENCE },
      { aiTool, mutateStore, manual: true, log: () => {} },
    );

    expect(result.status).toBe("dispatched");
    expect(calls.filter((call) => call.command === "session-create")).toHaveLength(1);
    expect(calls.filter((call) => call.command === "talk")).toHaveLength(2);
    expect(calls.filter((call) => call.command === "talk").every((call) => call.target === "manual-session")).toBe(true);
  });
});
