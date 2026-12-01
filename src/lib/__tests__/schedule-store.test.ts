import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  entryFromLegacyAdd,
  isScheduleEntry,
  mutateScheduleStore,
  readScheduleStore,
  SCHEDULE_STORE_VERSION,
  scheduleStorePath,
  ScheduleStoreCorruptError,
  type ScheduleEntry,
} from "../schedule-store";

const testHome = mkdtempSync(join(tmpdir(), "schedule-store-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

const stateDir = join(testHome, ".use-code-cli");
const storePath = join(stateDir, "schedule.json");

function legacy(id = "add-1", title = "Test") {
  return {
    id,
    title,
    kind: "once" as const,
    project: "p",
    targetDate: "2026-11-22",
    item: {
      id,
      sessionId: "s",
      sessionName: "n",
      title,
      time: "09:00",
      kind: "once" as const,
      cadence: "Today only",
      days: [0],
      completed: false as const,
      href: "/",
    },
  };
}

function makeEntry(id = "add-1", title = "Test"): ScheduleEntry {
  return entryFromLegacyAdd(legacy(id, title));
}

beforeEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("schedule store v1", () => {
  it("defaults to ~/.use-code-cli/schedule.json under HOME", () => {
    expect(scheduleStorePath()).toBe(storePath);
  });

  it("round-trips entries with a versioned envelope", async () => {
    await mutateScheduleStore((entries) => { entries.push(makeEntry()); });
    const read = readScheduleStore();
    expect(read.recovery).toEqual({ state: "ok", writesPaused: false });
    expect(read.entries.map((e) => e.clientId)).toEqual(["add-1"]);

    const raw = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
    expect(raw.version).toBe(SCHEDULE_STORE_VERSION);
    expect(raw.generator).toBe("use-code-cli");
    expect(Array.isArray(raw.entries)).toBe(true);
  });

  it("upserts by clientId through idempotent domain logic", async () => {
    const first = makeEntry("add-1", "first");
    await mutateScheduleStore((entries) => { entries.push(first); });
    await mutateScheduleStore((entries) => {
      const existing = entries.find((e) => e.clientId === "add-1");
      if (existing) existing.title = "second";
    });
    expect(readScheduleStore().entries).toHaveLength(1);
    expect(readScheduleStore().entries[0]?.title).toBe("second");
  });

  it("migrates legacy adds shape to entries", () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      adds: [legacy("legacy-1", "Legacy")],
    }));
    const read = readScheduleStore();
    expect(read.recovery.state).toBe("ok");
    expect(read.entries).toHaveLength(1);
    expect(read.entries[0]?.clientId).toBe("legacy-1");
    expect(read.entries[0]?.origin).toBe("user");
    expect(isScheduleEntry(read.entries[0])).toBe(true);
  });

  it("preserves per-occurrence completions", async () => {
    await mutateScheduleStore((entries) => {
      const entry = makeEntry();
      entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
      entries.push(entry);
    });
    expect(readScheduleStore().entries[0]?.completions["2026-11-22"]?.by).toBe("web");
  });

  it("quarantines malformed JSON and restores from .bak", () => {
    mkdirSync(stateDir, { recursive: true });
    const good = {
      version: 1,
      generator: "use-code-cli",
      updatedAt: "2026-01-01T00:00:00.000Z",
      entries: [makeEntry("bak-1", "Backup")],
    };
    writeFileSync(`${storePath}.bak`, JSON.stringify(good));
    writeFileSync(storePath, "{ definitely not json");

    const read = readScheduleStore();
    expect(read.recovery).toEqual({ state: "recovered", writesPaused: false });
    expect(read.entries[0]?.clientId).toBe("bak-1");
    expect(readdirSync(stateDir).some((name) => name.startsWith("schedule.corrupt."))).toBe(true);
  });

  it("becomes read-only when both store and backup are corrupt", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storePath, "garbage");
    writeFileSync(`${storePath}.bak`, "more garbage");
    const read = readScheduleStore();
    expect(read.recovery).toEqual({ state: "corrupt", writesPaused: true });
    await expect(mutateScheduleStore((entries) => { entries.push(makeEntry()); }))
      .rejects.toBeInstanceOf(ScheduleStoreCorruptError);
  });

  it("writes atomically and keeps a .bak after a subsequent write", async () => {
    await mutateScheduleStore((entries) => { entries.push(makeEntry("a")); });
    await mutateScheduleStore((entries) => { entries.push(makeEntry("b")); });
    expect(readScheduleStore().entries.map((e) => e.clientId).sort()).toEqual(["a", "b"]);
    expect(existsSync(`${storePath}.bak`)).toBe(true);
    const bak = JSON.parse(readFileSync(`${storePath}.bak`, "utf8"));
    expect(Array.isArray(bak.entries)).toBe(true);
  });

  it("serializes concurrent writes under the lock", async () => {
    await Promise.all([
      mutateScheduleStore((entries) => { entries.push(makeEntry("a")); }),
      mutateScheduleStore((entries) => { entries.push(makeEntry("b")); }),
    ]);
    expect(readScheduleStore().entries.map((e) => e.clientId).sort()).toEqual(["a", "b"]);
  });
});
