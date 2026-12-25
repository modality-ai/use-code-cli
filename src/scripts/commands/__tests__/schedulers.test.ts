import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleStore } from "../../../lib/stores/schedule-store";
import { entryFromDraft } from "../../../lib/stores/helper/schedule-entry";

const testHome = mkdtempSync(join(tmpdir(), "schedulers-cmd-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const stateDir = join(testHome, ".use-code-cli");

function draftPayload(id = "web-1", whatToDo = "Morning stretch") {
  return {
    id,
    whatToDo,
    kind: "once" as const,
    project: "alpha",
    targetDate: "2026-11-22",
    item: {
      id,
      sessionIdOrName: "alpha",
      whatToDo,
      time: "08:00",
      kind: "once" as const,
      cadence: "Today only",
      days: [0],
      completed: false as const,
      href: "/my/project/alpha",
    },
  };
}

beforeEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("schedulers command (approved naming)", () => {
  it("lists cronTasks, secondTasks, and schedule separately", async () => {
    const { schedulersCommand } = await import("../schedulers");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStore.path(), JSON.stringify({
      version: 1,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries: [entryFromDraft(draftPayload())],
    }));

    const result = await schedulersCommand.execute({} as any);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data.cronTasks)).toBe(true);
    expect(Array.isArray(result.data.secondTasks)).toBe(true);
    expect(result.data.schedule).toBeDefined();
    expect(result.data.schedule.count).toBe(1);
    expect(result.data.schedule.entries).toHaveLength(1);
    expect(result.data.schedule.entries[0].whatToDo).toBe("Morning stretch");
    expect(result.data.schedule.recovery.state).toBe("ok");

    // primary keys only
    expect(result.data.first).toBeUndefined();
    expect(result.data.second).toBeUndefined();
    expect(result.data.web).toBeUndefined();
  });

  it("does not leak transcript projections or code-task modules into schedule", async () => {
    const { schedulersCommand } = await import("../schedulers");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStore.path(), JSON.stringify({
      version: 1,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries: [entryFromDraft(draftPayload())],
    }));

    const result = await schedulersCommand.execute({} as any);
    const scheduleEntries = result.data.schedule.entries as Array<{ id: string; whatToDo: string }>;
    expect(scheduleEntries.every((entry) => !entry.id.startsWith("claude:cron:"))).toBe(true);
    expect(scheduleEntries.every((entry) => !entry.id.startsWith("claude:monitor:"))).toBe(true);

    const cronNames = (result.data.cronTasks as Array<{ name: string }>).map((t) => t.name);
    const secondNames = (result.data.secondTasks as Array<{ name: string }>).map((t) => t.name);
    const scheduleIds = new Set(scheduleEntries.map((entry) => entry.id));
    for (const name of [...cronNames, ...secondNames]) {
      expect(scheduleIds.has(name)).toBe(false);
    }
  });

  it("reports schedule corruption without hiding code-task sections", async () => {
    const { schedulersCommand } = await import("../schedulers");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStore.path(), "{ broken");
    writeFileSync(`${scheduleStore.path()}.bak`, "{ also broken");

    const result = await schedulersCommand.execute({} as any);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data.cronTasks)).toBe(true);
    expect(Array.isArray(result.data.secondTasks)).toBe(true);
    expect(result.data.schedule.entries).toEqual([]);
    expect(result.data.schedule.recovery.state).toBe("corrupt");
    expect(result.data.schedule.recovery.writesPaused).toBe(true);
  });
});

describe("schedulers --run manual dispatch", () => {
  function writeEntry(entry: ReturnType<typeof entryFromDraft>) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStore.path(), JSON.stringify({
      version: 3,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries: [entry],
    }));
  }

  function fakeModules() {
    let taskRuns = 0;
    let secondRuns = 0;
    const tasks = [{
      name: "task-alpha.ts",
      schedule: "0 9 * * *",
      run: () => { taskRuns += 1; },
    }];
    const secondModules = [{
      name: "second-alpha.ts",
      schedule: "*/15 * * * * *",
      timeZone: "UTC",
      run: () => { secondRuns += 1; },
    }];
    return {
      tasks,
      secondModules,
      get taskRuns() { return taskRuns; },
      get secondRuns() { return secondRuns; },
    };
  }

  it("dispatches an exact active entry id manually and skips task modules", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const entry = entryFromDraft(draftPayload("manual-1"));
    writeEntry(entry);
    const modules = fakeModules();
    const calls: Array<{ candidate: any; deps: any }> = [];
    const fakeDispatchEntry = async (candidate: any, deps: any) => {
      calls.push({ candidate, deps });
      return {
        status: "dispatched" as const,
        entryId: candidate.entry.id,
        occurrence: candidate.occurrence,
        sessionId: "session-1",
        msgId: "msg-1",
      };
    };

    const result = await (schedulersCommand.execute as any)(
      { run: entry.id },
      {
        dispatchEntry: fakeDispatchEntry,
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result.success).toBe(true);
    expect(result.data.manualDispatch.status).toBe("dispatched");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.candidate.entry.id).toBe(entry.id);
    expect(calls[0]?.candidate.occurrence).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(calls[0]?.deps.manual).toBe(true);
    expect(calls[0]?.deps.mutateStore).toBeFunction();
    expect(modules.taskRuns).toBe(0);
    expect(modules.secondRuns).toBe(0);
  });

  it("dispatches a disabled entry id manually", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const entry = entryFromDraft(draftPayload("manual-disabled"));
    entry.enabled = false;
    writeEntry(entry);
    const modules = fakeModules();
    const calls: any[] = [];

    const result = await (schedulersCommand.execute as any)(
      { run: entry.id },
      {
        dispatchEntry: async (candidate: any, deps: any) => {
          calls.push({ candidate, deps });
          return { status: "dispatched", entryId: candidate.entry.id, occurrence: candidate.occurrence };
        },
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].candidate.entry.id).toBe(entry.id);
    expect(calls[0].deps.manual).toBe(true);
    expect(modules.taskRuns).toBe(0);
  });

  it("returns failure when manual dispatch fails", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const entry = entryFromDraft(draftPayload("manual-failed"));
    writeEntry(entry);
    const modules = fakeModules();

    const result = await (schedulersCommand.execute as any)(
      { run: entry.id },
      {
        dispatchEntry: async (candidate: any) => ({
          status: "failed",
          entryId: candidate.entry.id,
          occurrence: candidate.occurrence,
          sessionId: "session-failed",
          lastError: "talk exploded",
        }),
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result.success).toBe(false);
    expect(result.message).toBe("talk exploded");
    expect(result.data.manualDispatch).toMatchObject({
      status: "failed",
      lastError: "talk exploded",
    });
    expect(modules.taskRuns).toBe(0);
    expect(modules.secondRuns).toBe(0);
  });

  it("returns failure when manual dispatch is skipped", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const entry = entryFromDraft(draftPayload("manual-skipped"));
    writeEntry(entry);
    const modules = fakeModules();

    const result = await (schedulersCommand.execute as any)(
      { run: entry.id },
      {
        dispatchEntry: async (candidate: any) => ({
          status: "skipped",
          entryId: candidate.entry.id,
          occurrence: candidate.occurrence,
          reason: "manual",
        }),
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result.success).toBe(false);
    expect(result.message).toBe("schedule entry is no longer available");
    expect(result.data.manualDispatch).toMatchObject({ status: "skipped", reason: "manual" });
    expect(modules.taskRuns).toBe(0);
    expect(modules.secondRuns).toBe(0);
  });

  it("fails clearly when --run matches neither an entry nor a task", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const modules = fakeModules();
    const target = "no-such-entry-or-task";

    const result = await (schedulersCommand.execute as any)(
      { run: target },
      {
        dispatchEntry: async () => {
          throw new Error("should not dispatch");
        },
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result).toEqual({
      success: false,
      message: `No schedule entry or task matches ${target}`,
    });
    expect(modules.taskRuns).toBe(0);
    expect(modules.secondRuns).toBe(0);
  });

  it("keeps bare --run as a successful run-all", async () => {
    const { schedulersCommand } = await import("../schedulers");
    const modules = fakeModules();

    const result = await (schedulersCommand.execute as any)(
      { run: "" },
      {
        dispatchEntry: async () => {
          throw new Error("should not dispatch");
        },
        loadTasks: async () => modules.tasks,
        scan: async () => modules.secondModules,
      },
    );

    expect(result.success).toBe(true);
    expect(modules.taskRuns).toBe(1);
    expect(modules.secondRuns).toBe(1);
  });
});
