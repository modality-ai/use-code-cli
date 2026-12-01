import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schedulerCommand } from "../scheduler";
import { entryFromLegacyAdd, scheduleStorePath } from "../../../lib/schedule-store";

const testHome = mkdtempSync(join(tmpdir(), "scheduler-cmd-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const stateDir = join(testHome, ".use-code-cli");

function legacy(id = "sched-1", title = "Morning stretch") {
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

function seed(entries = [entryFromLegacyAdd(legacy() as any)]) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(scheduleStorePath(), JSON.stringify({
    version: 1,
    generator: "use-code-cli",
    updatedAt: new Date().toISOString(),
    entries,
  }, null, 2));
}

beforeEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("scheduler command (domain 1)", () => {
  it("lists active schedule entries", async () => {
    const deleted = entryFromLegacyAdd(legacy("deleted", "Old") as any);
    deleted.deletedAt = deleted.updatedAt;
    seed([entryFromLegacyAdd(legacy() as any), deleted]);

    const result = await schedulerCommand.execute({} as any);
    expect(result.success).toBe(true);
    expect(result.data.count).toBe(1);
    expect(result.data.entries[0].title).toBe("Morning stretch");
  });

  it("soft-deletes by id and persists deletedAt/updatedAt", async () => {
    const entry = entryFromLegacyAdd(legacy() as any);
    seed([entry]);

    const result = await schedulerCommand.execute({ delete: entry.id } as any);
    expect(result.success).toBe(true);
    expect(result.data.deleted).toBe(true);

    const raw = JSON.parse(readFileSync(scheduleStorePath(), "utf8"));
    expect(raw.entries[0].deletedAt).toBeTruthy();
    expect(raw.entries[0].updatedAt).toBe(raw.entries[0].deletedAt);
  });

  it("returns not found for a missing id", async () => {
    seed();
    const result = await schedulerCommand.execute({ delete: "missing" } as any);
    expect(result.success).toBe(false);
    expect(result.message).toContain("not found");
  });

  it("returns conflict for a stale updated-at token", async () => {
    const entry = entryFromLegacyAdd(legacy() as any);
    seed([entry]);
    const result = await schedulerCommand.execute({
      delete: entry.id,
      "updated-at": "2020-01-01T00:00:00.000Z",
    } as any);
    expect(result.success).toBe(false);
    expect(result.message.toLowerCase()).toContain("updated");
    expect(result.data.current.id).toBe(entry.id);
  });

  it("refuses delete when store is corrupt and writes are paused", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStorePath(), "{ broken");
    writeFileSync(`${scheduleStorePath()}.bak`, "{ also broken");

    const result = await schedulerCommand.execute({ delete: "sched-1" } as any);
    expect(result.success).toBe(false);
    expect(result.message.toLowerCase()).toContain("corrupt");
  });

  it("reports corrupt store on list", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStorePath(), "{ broken");
    writeFileSync(`${scheduleStorePath()}.bak`, "{ also broken");

    const result = await schedulerCommand.execute({} as any);
    expect(result.success).toBe(false);
    expect(result.message.toLowerCase()).toContain("corrupt");
  });
});
