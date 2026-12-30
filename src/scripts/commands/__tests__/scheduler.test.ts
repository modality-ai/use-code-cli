import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schedulerCommand } from "../scheduler";
import { scheduleStore, scheduleTrashStore } from "../../../lib/stores/schedule-store";
import { entryFromDraft } from "../../../lib/stores/helper/schedule-entry";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "scheduler-cmd-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);
const stateDir = join(testHome, ".use-code-cli");

function draftPayload(id = "sched-1", whatToDo = "Morning stretch") {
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

function seed(entries = [entryFromDraft(draftPayload() as any)]) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(scheduleStore.path(), JSON.stringify({
    version: 1,
    generator: "use-code-cli",
    updatedAt: new Date().toISOString(),
    entries,
  }, null, 2));
}

function trashed(clientId = "trashed", title = "Old") {
  const entry = entryFromDraft(draftPayload(clientId, title) as any);
  entry.deletedAt = entry.updatedAt;
  return entry;
}

const resetState = () => rmSync(stateDir, { recursive: true, force: true });
beforeEach(resetState);

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

describe("scheduler command (domain 1)", () => {
  it("lists the active entries, or the trashed ones with --list-trash", async () => {
    await named("lists active schedule entries", async () => {
      const deleted = entryFromDraft(draftPayload("deleted", "Old") as any);
      deleted.deletedAt = deleted.updatedAt;
      seed([entryFromDraft(draftPayload() as any), deleted]);

      const result = await schedulerCommand.execute({} as any);
      expect(result.success).toBe(true);
      expect(result.data.count).toBe(1);
      expect(result.data.entries[0].whatToDo).toBe("Morning stretch");
    });
    resetState();
    await named("lists trashed entries with --list-trash and --trash alias", async () => {
      const old = trashed();
      seed([old, entryFromDraft(draftPayload("active", "Current") as any)]);

      const list = await schedulerCommand.execute({ "list-trash": true } as any);
      expect(list.success).toBe(true);
      expect(list.data.count).toBe(1);
      expect(list.data.entries[0].id).toBe(old.id);

      const alias = await schedulerCommand.execute({ trash: true } as any);
      expect(alias.data.count).toBe(1);
    });
  });

  it("soft-deletes by id and persists deletedAt/updatedAt", async () => {
    const entry = entryFromDraft(draftPayload() as any);
    seed([entry]);

    const result = await schedulerCommand.execute({ delete: entry.id } as any);
    expect(result.success).toBe(true);
    expect(result.data.deleted).toBe(true);

    const activeRaw = JSON.parse(readFileSync(scheduleStore.path(), "utf8"));
    const trashRaw = JSON.parse(readFileSync(scheduleTrashStore.path(), "utf8"));
    expect(activeRaw.entries).toHaveLength(0);
    expect(trashRaw.entries[0].deletedAt).toBeTruthy();
    expect(trashRaw.entries[0].updatedAt).toBe(trashRaw.entries[0].deletedAt);
  });

  it("refuses a missing id, a stale updated-at and two actions at once", async () => {
    await named("returns not found for a missing id", async () => {
      seed();
      const result = await schedulerCommand.execute({ delete: "missing" } as any);
      expect(result.success).toBe(false);
      expect(result.message).toContain("not found");
    });
    resetState();
    await named("returns conflict for a stale updated-at token", async () => {
      const entry = entryFromDraft(draftPayload() as any);
      seed([entry]);
      const result = await schedulerCommand.execute({
        delete: entry.id,
        "updated-at": "2020-01-01T00:00:00.000Z",
      } as any);
      expect(result.success).toBe(false);
      expect(result.message.toLowerCase()).toContain("updated");
      expect(result.data.current.id).toBe(entry.id);
    });
    resetState();
    await named("rejects restore for missing ids and stale tokens", async () => {
      seed();
      const missing = await schedulerCommand.execute({ restore: "missing" } as any);
      expect(missing.success).toBe(false);
      expect(missing.message).toContain("not found");

      const old = trashed();
      seed([old]);
      const stale = await schedulerCommand.execute({
        restore: old.id,
        "updated-at": "2020-01-01T00:00:00.000Z",
      } as any);
      expect(stale.success).toBe(false);
      expect(stale.message.toLowerCase()).toContain("updated");
      expect(stale.data.current.id).toBe(old.id);
    });
    resetState();
    await named("rejects multiple action flags", async () => {
      seed();
      const result = await schedulerCommand.execute({ delete: "a", "empty-trash": true } as any);
      expect(result.success).toBe(false);
      expect(result.message).toContain("one action");
    });
  });

  it("every action reports a corrupt store", async () => {
    await named("refuses delete when store is corrupt and writes are paused", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "{ broken");
      writeFileSync(`${scheduleStore.path()}.bak`, "{ also broken");

      const result = await schedulerCommand.execute({ delete: "sched-1" } as any);
      expect(result.success).toBe(false);
      expect(result.message.toLowerCase()).toContain("corrupt");
    });
    resetState();
    await named("reports corrupt store on list", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "{ broken");
      writeFileSync(`${scheduleStore.path()}.bak`, "{ also broken");

      const result = await schedulerCommand.execute({} as any);
      expect(result.success).toBe(false);
      expect(result.message.toLowerCase()).toContain("corrupt");
    });
    resetState();
    await named("reports corrupt store for trash actions", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "{ broken");
      writeFileSync(`${scheduleStore.path()}.bak`, "{ also broken");
      writeFileSync(scheduleTrashStore.path(), "{ broken");
      writeFileSync(`${scheduleTrashStore.path()}.bak`, "{ also broken");

      for (const args of [
        { "list-trash": true },
        { restore: "sched-1" },
        { "delete-permanent": "sched-1" },
        { "empty-trash": true },
      ]) {
        const result = await schedulerCommand.execute(args as any);
        expect(result.success).toBe(false);
        expect(result.message.toLowerCase()).toContain("corrupt");
      }
    });
  });

  it("restores a trashed entry and preserves its fields", async () => {
    const old = trashed("restore-1", "Restore me");
    old.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
    seed([old]);

    const result = await schedulerCommand.execute({ restore: old.id } as any);
    expect(result.success).toBe(true);
    expect(result.data.restored).toBe(true);
    expect(result.data.entry.deletedAt).toBeNull();
    expect(result.data.entry.clientId).toBe("restore-1");
    expect(result.data.entry.completions["2026-11-22"].by).toBe("web");

    const raw = JSON.parse(readFileSync(scheduleStore.path(), "utf8"));
    expect(raw.entries[0].deletedAt).toBeNull();
  });

  it("permanently deletes one trashed entry after a token check", async () => {
    const old = trashed("perm-1");
    const active = entryFromDraft(draftPayload("keep", "Keep") as any);
    seed([old, active]);

    const missing = await schedulerCommand.execute({ "delete-permanent": active.id } as any);
    expect(missing.success).toBe(false);
    expect(missing.message).toContain("not found");

    const stale = await schedulerCommand.execute({
      "delete-permanent": old.id,
      "updated-at": "2020-01-01T00:00:00.000Z",
    } as any);
    expect(stale.success).toBe(false);
    expect(stale.data.current.id).toBe(old.id);

    const result = await schedulerCommand.execute({ "delete-permanent": old.id } as any);
    expect(result.success).toBe(true);
    expect(result.data.permanent).toBe(true);
    const raw = JSON.parse(readFileSync(scheduleStore.path(), "utf8"));
    expect(raw.entries.map((entry: { id: string }) => entry.id)).toEqual([active.id]);
  });

  it("empties trash and is idempotent", async () => {
    seed([trashed("t1"), trashed("t2"), entryFromDraft(draftPayload("keep", "Keep") as any)]);

    const first = await schedulerCommand.execute({ "empty-trash": true } as any);
    expect(first.success).toBe(true);
    expect(first.data.removed).toBe(2);

    const second = await schedulerCommand.execute({ "empty-trash": true } as any);
    expect(second.data.removed).toBe(0);
    expect(readScheduleStoreCount()).toBe(1);
  });
});

function readScheduleStoreCount() {
  const raw = JSON.parse(readFileSync(scheduleStore.path(), "utf8")) as { entries: unknown[] };
  return raw.entries.length;
}
