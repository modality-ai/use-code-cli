import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryFromLegacyAdd, scheduleStorePath } from "../../../lib/schedule-store";

const testHome = mkdtempSync(join(tmpdir(), "schedulers-cmd-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const stateDir = join(testHome, ".use-code-cli");

function legacy(id = "web-1", title = "Morning stretch") {
  return {
    id,
    title,
    kind: "once" as const,
    project: "alpha",
    targetDate: "2026-11-22",
    item: {
      id,
      sessionId: "alpha",
      sessionName: "alpha",
      title,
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
    writeFileSync(scheduleStorePath(), JSON.stringify({
      version: 1,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries: [entryFromLegacyAdd(legacy() as any)],
    }));

    const result = await schedulersCommand.execute({} as any);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data.cronTasks)).toBe(true);
    expect(Array.isArray(result.data.secondTasks)).toBe(true);
    expect(result.data.schedule).toBeDefined();
    expect(result.data.schedule.count).toBe(1);
    expect(result.data.schedule.entries).toHaveLength(1);
    expect(result.data.schedule.entries[0].title).toBe("Morning stretch");
    expect(result.data.schedule.recovery.state).toBe("ok");

    // primary keys only
    expect(result.data.first).toBeUndefined();
    expect(result.data.second).toBeUndefined();
    expect(result.data.web).toBeUndefined();
  });

  it("does not leak transcript projections or code-task modules into schedule", async () => {
    const { schedulersCommand } = await import("../schedulers");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStorePath(), JSON.stringify({
      version: 1,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries: [entryFromLegacyAdd(legacy() as any)],
    }));

    const result = await schedulersCommand.execute({} as any);
    const scheduleEntries = result.data.schedule.entries as Array<{ id: string; title: string }>;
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
    writeFileSync(scheduleStorePath(), "{ broken");
    writeFileSync(`${scheduleStorePath()}.bak`, "{ also broken");

    const result = await schedulersCommand.execute({} as any);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data.cronTasks)).toBe(true);
    expect(Array.isArray(result.data.secondTasks)).toBe(true);
    expect(result.data.schedule.entries).toEqual([]);
    expect(result.data.schedule.recovery.state).toBe("corrupt");
    expect(result.data.schedule.recovery.writesPaused).toBe(true);
  });
});
