import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  moveEntryToTrash,
  mutateActiveScheduleStore,
  mutateScheduleStore,
  readActiveScheduleStore,
  readScheduleStore,
  readTrashScheduleStore,
  restoreEntryFromTrash,
  SCHEDULE_STORE_VERSION,
  scheduleStore,
  ScheduleStoreCorruptError,
} from "../schedule-store";
import {
  deleteTrashedEntryPermanently,
  emptyTrashedEntries,
  entryFromDraft,
  isScheduleEntry,
  listTrashedEntries,
  restoreTrashedEntry,
  type ScheduleEntry,
} from "../helper/schedule-entry";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "schedule-store-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);

const stateDir = join(testHome, ".use-code-cli");
const storePath = join(stateDir, "schedule.json");
const trashPath = join(stateDir, "schedule-trash.json");

function draftPayload(id = "add-1", whatToDo = "Test") {
  return {
    id,
    whatToDo,
    kind: "once" as const,
    project: "p",
    targetDate: "2026-11-22",
    item: {
      id,
      sessionIdOrName: "s",
      whatToDo,
      time: "09:00",
      kind: "once" as const,
      cadence: "Today only",
      days: [0],
      completed: false as const,
      href: "/",
    },
  };
}

function makeEntry(id = "add-1", whatToDo = "Test"): ScheduleEntry {
  return entryFromDraft(draftPayload(id, whatToDo));
}

function writeRawStore(entries: unknown[], version = 2) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(storePath, JSON.stringify({
    version,
    generator: "use-code-cli",
    updatedAt: "2026-12-03T00:00:00.000Z",
    entries,
  }, null, 2));
}

const setUp = () => {
  rmSync(stateDir, { recursive: true, force: true });
};
beforeEach(setUp);

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

describe("schedule store v1", () => {
  it("lives in ~/.use-code-cli and round-trips in a versioned envelope", () => inTurn({
    "defaults to ~/.use-code-cli/schedule.json under HOME": () => {
      expect(scheduleStore.path()).toBe(storePath);
    },
    "round-trips entries with a versioned envelope": async () => {
      await mutateScheduleStore((entries) => { entries.push(makeEntry()); });
      const read = readScheduleStore();
      expect(read.recovery).toEqual({ state: "ok", writesPaused: false });
      expect(read.entries.map((e) => e.clientId)).toEqual(["add-1"]);

      const raw = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
      expect(raw.version).toBe(SCHEDULE_STORE_VERSION);
      expect(raw.generator).toBe("use-code-cli");
      expect(Array.isArray(raw.entries)).toBe(true);
    },
  }, setUp));

  it("refuses a store holding an unrecognised entry instead of silently dropping it", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      generator: "use-code-cli",
      updatedAt: "2026-11-22T00:00:00.000Z",
      entries: [makeEntry("keep"), { id: "old", title: "Legacy" }],
    }));

    const read = await readActiveScheduleStore();
    expect(read.entries).toHaveLength(0);
    expect(read.recovery).toEqual({ state: "corrupt", writesPaused: true });
    expect(readFileSync(storePath, "utf8")).toContain("\"Legacy\"");
  });

  it("upserts by clientId through idempotent domain logic", async () => {
    const first = makeEntry("add-1", "first");
    await mutateScheduleStore((entries) => { entries.push(first); });
    await mutateScheduleStore((entries) => {
      const existing = entries.find((e) => e.clientId === "add-1");
      if (existing) existing.whatToDo = "second";
    });
    expect(readScheduleStore().entries).toHaveLength(1);
    expect(readScheduleStore().entries[0]?.whatToDo).toBe("second");
  });

  it("requires the timing shape", () => {
    const entry = makeEntry("timing-1");
    expect(entry.timing).toEqual({
      kind: "once",
      cron: "0 9 22 11 *",
      timeZone: expect.any(String),
    });
    expect(entry.endsOn).toBe("2026-11-22");
    expect(isScheduleEntry(entry)).toBe(true);

    const routine = makeEntry("timing-routine");
    routine.timing = { kind: "routine", cron: "0 9 * * 1-5", timeZone: "UTC" };
    routine.endsOn = null;
    expect(isScheduleEntry(routine)).toBe(true);
    routine.timing = { kind: "routine", cron: "0  9 * * 1-5", timeZone: "UTC" };
    expect(isScheduleEntry(routine)).toBe(false);

    const notDateSpecific = makeEntry("timing-not-date");
    notDateSpecific.timing = { kind: "once", cron: "0 9 * * *", timeZone: "UTC" };
    expect(isScheduleEntry(notDateSpecific)).toBe(false);

    const wrongEndsOn = makeEntry("timing-wrong-end");
    wrongEndsOn.endsOn = "2026-11-23";
    expect(isScheduleEntry(wrongEndsOn)).toBe(false);

    const multiDate = makeEntry("timing-multi-date");
    multiDate.timing = { kind: "once", cron: "0 9 22,23 11 *", timeZone: "UTC" };
    expect(isScheduleEntry(multiDate)).toBe(false);

    const missingEndsOn = makeEntry("timing-no-end");
    missingEndsOn.endsOn = null;
    expect(isScheduleEntry(missingEndsOn)).toBe(false);
  });

  it("notes and session ids are validated, normalized and kept", () => inTurn({
    "accepts string or null notes and normalizes notes from a draft": () => {
      const entry = makeEntry("notes-null");
      expect(entry.notes).toBeNull();
      expect(isScheduleEntry(entry)).toBe(true);

      entry.notes = "  Bring shoes  ";
      expect(isScheduleEntry(entry)).toBe(true);

      entry.notes = null;
      expect(isScheduleEntry(entry)).toBe(true);

      entry.notes = 42 as unknown as ScheduleEntry["notes"];
      expect(isScheduleEntry(entry)).toBe(false);

      const withNotes = entryFromDraft({ ...draftPayload("notes-draft"), notes: "  Bring shoes " });
      expect(withNotes.notes).toBe("Bring shoes");
      expect(isScheduleEntry(withNotes)).toBe(true);

      const blank = entryFromDraft({ ...draftPayload("notes-blank"), notes: "   " });
      expect(blank.notes).toBeNull();
    },
    "defaults a missing sessionId to null and validates resolved ids": async () => {
      const entry = makeEntry("session-field");
      expect(entry.sessionId).toBeNull();
      expect(isScheduleEntry(entry)).toBe(true);

      entry.sessionId = "live-session-1";
      expect(isScheduleEntry(entry)).toBe(true);

      entry.sessionId = "";
      expect(isScheduleEntry(entry)).toBe(false);
      entry.sessionId = 42 as unknown as ScheduleEntry["sessionId"];
      expect(isScheduleEntry(entry)).toBe(false);

      const legacy = makeEntry("session-legacy") as unknown as Record<string, unknown>;
      delete legacy.sessionId;
      writeRawStore([legacy]);
      const read = await readActiveScheduleStore();
      expect(read.recovery).toEqual({ state: "ok", writesPaused: false });
      expect(read.entries[0]?.sessionId).toBeNull();

      const invalid = makeEntry("session-invalid") as unknown as Record<string, unknown>;
      invalid.sessionId = 7;
      writeRawStore([invalid]);
      expect((await readActiveScheduleStore()).recovery).toEqual({ state: "corrupt", writesPaused: true });
    },
    "persists and reads notes through the active store": async () => {
      const entry = makeEntry("notes-persist");
      entry.notes = "Bring shoes";
      await mutateActiveScheduleStore((entries) => { entries.push(entry); });
      expect((await readActiveScheduleStore()).entries[0]?.notes).toBe("Bring shoes");
    },
  }, setUp));

  it("preserves per-occurrence completions", async () => {
    await mutateScheduleStore((entries) => {
      const entry = makeEntry();
      entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
      entries.push(entry);
    });
    expect(readScheduleStore().entries[0]?.completions["2026-11-22"]?.by).toBe("web");
  });

  it("a malformed file is set aside and restored from .bak, also for the next read", () => inTurn({
    "quarantines malformed JSON and restores from .bak": () => {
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
    },
    "keeps recovered entries on the next read, before any write": async () => {
      mkdirSync(stateDir, { recursive: true });
      const good = {
        version: SCHEDULE_STORE_VERSION,
        generator: "use-code-cli",
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [makeEntry("bak-2", "Backup")],
      };
      writeFileSync(`${storePath}.bak`, JSON.stringify(good));
      writeFileSync(storePath, "{ definitely not json");

      expect((await readActiveScheduleStore()).recovery.state).toBe("recovered");
      const again = await readActiveScheduleStore();
      expect(again.recovery.state).toBe("ok");
      expect(again.entries.map((entry) => entry.clientId)).toEqual(["bak-2"]);
    },
  }, setUp));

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

  it("lists trashed entries only", async () => {
    const trashed = makeEntry("trashed");
    trashed.deletedAt = trashed.updatedAt;
    await mutateScheduleStore((entries) => {
      entries.push(trashed, makeEntry("active"));
    });
    expect(readScheduleStore().entries).toHaveLength(2);
    expect(listTrashedEntries(readScheduleStore().entries).map((e) => e.clientId)).toEqual(["trashed"]);
  });

  it("a restore needs a trashed entry and its token, and keeps the entry's fields", () => inTurn({
    "restores a trashed entry and preserves its domain-1 fields": async () => {
      const entry = makeEntry("r1", "Restore me");
      entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
      await mutateScheduleStore((entries) => {
        entry.deletedAt = entry.updatedAt;
        entry.updatedAt = entry.deletedAt;
        entries.push(entry);
      });
      const trashedUpdatedAt = readScheduleStore().entries[0]?.updatedAt ?? "";

      const result = await mutateScheduleStore((entries) => restoreTrashedEntry(entries, entry.id, trashedUpdatedAt));
      expect(result.type).toBe("ok");

      const restored = readScheduleStore().entries[0];
      expect(restored?.deletedAt).toBeNull();
      expect(Date.parse(restored?.updatedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(trashedUpdatedAt));
      expect(restored?.clientId).toBe("r1");
      expect(restored?.completions["2026-11-22"]?.by).toBe("web");
      expect(restored?.enabled).toBe(entry.enabled);
      expect(restored?.timing).toEqual(entry.timing);
    },
    "rejects restore for active entries and stale tokens": async () => {
      const entry = makeEntry("r2");
      await mutateScheduleStore((entries) => { entries.push(entry); });
      const active = await mutateScheduleStore((entries) => restoreTrashedEntry(entries, entry.id, entry.updatedAt));
      expect(active.type).toBe("not-found");

      await mutateScheduleStore((entries) => {
        const draft = entries[0];
        if (draft) {
          draft.deletedAt = draft.updatedAt;
          draft.updatedAt = draft.deletedAt;
        }
      });
      const stale = await mutateScheduleStore((entries) => restoreTrashedEntry(entries, entry.id, "stale"));
      expect(stale.type).toBe("conflict");
    },
  }, setUp));

  it("permanently deletes one trashed entry after a token check", async () => {
    const trashed = makeEntry("p1");
    const active = makeEntry("keep");
    trashed.deletedAt = trashed.updatedAt;
    await mutateScheduleStore((entries) => { entries.push(trashed, active); });
    // The write splits trashed into the trash store, so the active store's
    // first entry is "keep" — the token must come from the trashed entry
    // itself, not from whichever entry happens to be first.
    const token = trashed.updatedAt;

    const stale = await mutateScheduleStore((entries) => deleteTrashedEntryPermanently(entries, trashed.id, "stale"));
    expect(stale.type).toBe("conflict");
    const missing = await mutateScheduleStore((entries) => deleteTrashedEntryPermanently(entries, active.id, active.updatedAt));
    expect(missing.type).toBe("not-found");

    const result = await mutateScheduleStore((entries) => deleteTrashedEntryPermanently(entries, trashed.id, token));
    expect(result.type).toBe("ok");
    expect(readScheduleStore().entries.map((e) => e.clientId)).toEqual(["keep"]);
  });

  it("empties trash atomically and keeps the previous state in .bak", async () => {
    const first = makeEntry("t1");
    const second = makeEntry("t2");
    first.deletedAt = first.updatedAt;
    second.deletedAt = second.updatedAt;
    await mutateScheduleStore((entries) => { entries.push(first, second, makeEntry("keep")); });

    const removed = await mutateScheduleStore((entries) => emptyTrashedEntries(entries));
    expect(removed).toBe(2);
    expect(readScheduleStore().entries.map((e) => e.clientId)).toEqual(["keep"]);
    expect(existsSync(`${storePath}.bak`)).toBe(true);
    const activeBak = JSON.parse(readFileSync(`${storePath}.bak`, "utf8")) as { entries: Array<{ clientId: string }> };
    const trashBak = JSON.parse(readFileSync(`${trashPath}.bak`, "utf8")) as { entries: Array<{ clientId: string }> };
    expect(activeBak.entries.map((entry) => entry.clientId)).toEqual(["keep"]);
    expect(trashBak.entries.map((entry) => entry.clientId).sort()).toEqual(["t1", "t2"]);
  });
});

describe("schedule store v3 dispatches", () => {
  it("dispatch markers: empty on new and old entries, and round-tripped", () => inTurn({
    "initializes dispatch markers on new entries": () => {
      const entry = entryFromDraft(draftPayload("dispatch-new"));
      expect(entry.dispatches).toEqual({});
      expect(isScheduleEntry(entry)).toBe(true);
    },
    "defaults missing dispatches on v2 entries and persists version 3 on the next write": async () => {
      const v2Entry = makeEntry("v2-entry", "Legacy v2");
      delete (v2Entry as Partial<ScheduleEntry>).dispatches;
      writeRawStore([v2Entry], 2);

      const read = await readActiveScheduleStore();
      expect(read.recovery).toEqual({ state: "ok", writesPaused: false });
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0]?.dispatches).toEqual({});

      await mutateActiveScheduleStore((entries) => { entries.push(makeEntry("v3-entry", "Current v3")); });
      const raw = JSON.parse(readFileSync(storePath, "utf8")) as {
        version: number;
        entries: Array<{ clientId: string | null; dispatches?: unknown }>;
      };
      expect(raw.version).toBe(3);
      expect(raw.entries.map((entry) => entry.clientId).sort()).toEqual(["v2-entry", "v3-entry"]);
      expect(raw.entries.every((entry) => entry.dispatches !== undefined)).toBe(true);
    },
    "round-trips pending, sent, and failed markers": async () => {
      const entry = makeEntry("dispatch-roundtrip");
      entry.dispatches = {
        "2026-12-03T09:00": {
          state: "pending",
          at: "2026-12-03T09:00:00.000Z",
          sessionId: "session-1",
          attempts: 1,
        },
        "2026-12-03T09:05": {
          state: "sent",
          at: "2026-12-03T09:05:02.000Z",
          sessionId: "session-1",
          msgId: "msg-1",
          attempts: 2,
        },
        "2026-12-03T09:10": {
          state: "failed",
          at: "2026-12-03T09:10:03.000Z",
          sessionId: "session-1",
          attempts: 3,
          lastError: "talk failed",
        },
      };
      await mutateActiveScheduleStore((entries) => { entries.push(entry); });

      const read = await readActiveScheduleStore();
      expect(read.entries[0]?.dispatches).toEqual(entry.dispatches);
      expect(isScheduleEntry(read.entries[0])).toBe(true);
    },
  }, setUp));

  it("invalid dispatch data is refused and the file left intact", () => inTurn({
    "quarantines invalid dispatch data and leaves the file intact": async () => {
      const at = "2026-12-03T09:00:00.000Z";
      const cases: Array<[string, string, Record<string, unknown>]> = [
        ["bad occurrence key", "2026-12-03 09:00", {
          state: "pending", at, sessionId: "session-1", attempts: 1,
        }],
        ["impossible occurrence key", "2026-13-40T99:99", {
          state: "pending", at, sessionId: "session-1", attempts: 1,
        }],
        ["bad state", "2026-12-03T09:00", {
          state: "queued", at, sessionId: "session-1", attempts: 1,
        }],
        ["zero attempts", "2026-12-03T09:00", {
          state: "pending", at, sessionId: "session-1", attempts: 0,
        }],
        ["fractional attempts", "2026-12-03T09:00", {
          state: "pending", at, sessionId: "session-1", attempts: 1.5,
        }],
        ["non-ISO at", "2026-12-03T09:00", {
          state: "pending", at: "not-a-date", sessionId: "session-1", attempts: 1,
        }],
      ];

      mkdirSync(stateDir, { recursive: true });
      for (const [name, key, marker] of cases) {
        const entry = makeEntry(`invalid-${name.replace(/\W+/g, "-")}`);
        entry.dispatches[key] = marker as any;
        const raw = JSON.stringify({
          version: 3,
          generator: "use-code-cli",
          updatedAt: "2026-12-03T00:00:00.000Z",
          entries: [entry],
        });
        writeFileSync(storePath, raw);

        const read = await readActiveScheduleStore();
        expect(read.recovery, name).toEqual({ state: "corrupt", writesPaused: true });
        expect(readFileSync(storePath, "utf8"), name).toBe(raw);
      }
    },
    "rejects malformed dispatch maps": () => {
      const entry = makeEntry("bad-map");
      expect(isScheduleEntry(entry)).toBe(true);

      entry.dispatches = [] as unknown as ScheduleEntry["dispatches"];
      expect(isScheduleEntry(entry)).toBe(false);
      entry.dispatches = null as unknown as ScheduleEntry["dispatches"];
      expect(isScheduleEntry(entry)).toBe(false);
    },
  }, setUp));
});

describe("schedule trash file split", () => {
  function writeActive(entries: ScheduleEntry[]) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storePath, JSON.stringify({
      version: SCHEDULE_STORE_VERSION,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries,
    }, null, 2));
  }

  function writeTrash(entries: ScheduleEntry[]) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(trashPath, JSON.stringify({
      version: SCHEDULE_STORE_VERSION,
      generator: "use-code-cli",
      updatedAt: new Date().toISOString(),
      entries,
    }, null, 2));
  }

  it("deleted entries live in the trash file, moved there once", () => inTurn({
    "moves deleted entries into schedule-trash.json and keeps active entries in schedule.json": async () => {
      const active = makeEntry("active", "Keep me");
      await mutateActiveScheduleStore((entries) => { entries.push(active); });

      const result = await moveEntryToTrash(active.id, active.updatedAt);
      expect(result.type).toBe("ok");

      const activeRaw = JSON.parse(readFileSync(storePath, "utf8")) as { entries: ScheduleEntry[] };
      const trashRaw = JSON.parse(readFileSync(trashPath, "utf8")) as { entries: ScheduleEntry[] };
      expect(activeRaw.entries).toHaveLength(0);
      expect(trashRaw.entries).toHaveLength(1);
      expect(trashRaw.entries[0]?.clientId).toBe("active");
      expect(trashRaw.entries[0]?.deletedAt).toBeTruthy();
      expect((await readTrashScheduleStore()).entries).toHaveLength(1);
      expect((await readActiveScheduleStore()).entries).toHaveLength(0);
    },
    "moves trashed entries out of the active file idempotently": async () => {
      const trashed = makeEntry("moved-trash", "Moved");
      trashed.deletedAt = trashed.updatedAt;
      const active = makeEntry("still-active", "Active");
      writeActive([trashed, active]);

      const first = await readTrashScheduleStore();
      expect(first.entries.map((entry) => entry.clientId)).toEqual(["moved-trash"]);
      const second = await readTrashScheduleStore();
      expect(second.entries.map((entry) => entry.clientId)).toEqual(["moved-trash"]);

      const activeOnly = await readActiveScheduleStore();
      expect(activeOnly.entries.map((entry) => entry.clientId)).toEqual(["still-active"]);
      const activeRaw = JSON.parse(readFileSync(storePath, "utf8")) as { entries: ScheduleEntry[] };
      expect(activeRaw.entries.map((entry) => entry.clientId)).toEqual(["still-active"]);
      expect((await readTrashScheduleStore()).recovery).toEqual({ state: "ok", writesPaused: false });
    },
  }, setUp));

  it("restores by moving back to active and clearing deletedAt", async () => {
    const entry = makeEntry("restore-split", "Restore me");
    entry.completions["2026-11-22"] = { at: "2026-11-22T10:00:00.000Z", by: "web" };
    await mutateActiveScheduleStore((entries) => { entries.push(entry); });
    const moved = await moveEntryToTrash(entry.id, entry.updatedAt);
    expect(moved.type).toBe("ok");
    if (moved.type !== "ok") return;

    const result = await restoreEntryFromTrash(entry.id, moved.entry.updatedAt);
    expect(result.type).toBe("ok");
    if (result.type !== "ok") return;
    expect(result.entry.deletedAt).toBeNull();
    expect(result.entry.clientId).toBe("restore-split");
    expect(result.entry.completions["2026-11-22"]?.by).toBe("web");
    expect(result.entry.enabled).toBe(entry.enabled);
    expect(result.entry.timing).toEqual(entry.timing);

    const active = (await readActiveScheduleStore()).entries;
    const trash = (await readTrashScheduleStore()).entries;
    expect(active.map((item) => item.id)).toEqual([entry.id]);
    expect(trash).toHaveLength(0);
  });

  it("skips migration safely when trash is corrupt without blocking active-only work", async () => {
    const trashed = makeEntry("blocked-trash", "Blocked");
    trashed.deletedAt = trashed.updatedAt;
    const active = makeEntry("live", "Live");
    writeActive([trashed, active]);
    writeTrash([] as ScheduleEntry[]);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(trashPath, "{ broken");
    writeFileSync(`${trashPath}.bak`, "{ also broken");

    const activeOnly = await readActiveScheduleStore();
    expect(activeOnly.entries.map((entry) => entry.clientId)).toEqual(["live"]);
    expect(activeOnly.recovery).toEqual({ state: "ok", writesPaused: false });
    await mutateActiveScheduleStore((entries) => {
      const item = entries.find((entry) => entry.clientId === "live");
      if (item) item.whatToDo = "Live edited";
    });
    const activeRaw = JSON.parse(readFileSync(storePath, "utf8")) as { entries: ScheduleEntry[] };
    expect(activeRaw.entries.map((entry) => entry.clientId).sort()).toEqual(["blocked-trash", "live"]);

    const trashOnly = await readTrashScheduleStore();
    expect(trashOnly.recovery).toEqual({ state: "corrupt", writesPaused: true });
    await expect(moveEntryToTrash(active.id, active.updatedAt))
      .rejects.toBeInstanceOf(ScheduleStoreCorruptError);
  });

  it("reconciles duplicate ids by updatedAt, preferring trash on ties", async () => {
    const activeOnly = makeEntry("dupe-new-active", "Newer active");
    activeOnly.id = "dupe-new-active";
    activeOnly.updatedAt = "2026-12-02T10:00:00.000Z";
    const trashOld = makeEntry("dupe-new-active", "Older trash");
    trashOld.id = "dupe-new-active";
    trashOld.deletedAt = trashOld.updatedAt;
    trashOld.updatedAt = "2026-12-01T10:00:00.000Z";

    const tieActive = makeEntry("dupe-tie", "Tie active");
    tieActive.id = "dupe-tie";
    tieActive.updatedAt = "2026-12-01T12:00:00.000Z";
    const tieTrash = makeEntry("dupe-tie", "Tie trash");
    tieTrash.id = "dupe-tie";
    tieTrash.deletedAt = tieTrash.updatedAt;
    tieTrash.updatedAt = "2026-12-01T12:00:00.000Z";

    writeActive([activeOnly, tieActive]);
    writeTrash([trashOld, tieTrash]);

    const active = await readActiveScheduleStore();
    const trash = await readTrashScheduleStore();
    expect(active.entries.map((entry) => entry.id)).toEqual(["dupe-new-active"]);
    expect(trash.entries.map((entry) => entry.id)).toEqual(["dupe-tie"]);
    expect(trash.entries.find((entry) => entry.id === "dupe-tie")?.deletedAt).toBeTruthy();
    expect(active.entries.find((entry) => entry.id === "dupe-new-active")?.deletedAt).toBeNull();
  });

  it("one corrupt file never blocks reading the other", () => inTurn({
    "keeps active-only reads available when trash is corrupt": async () => {
      const active = makeEntry("active-only", "Still readable");
      writeActive([active]);
      writeTrash([] as ScheduleEntry[]);
      writeFileSync(trashPath, "{ broken");
      writeFileSync(`${trashPath}.bak`, "{ also broken");

      const result = await readActiveScheduleStore();
      expect(result.entries.map((entry) => entry.clientId)).toEqual(["active-only"]);
      expect(result.recovery).toEqual({ state: "ok", writesPaused: false });
    },
    "keeps trash-only reads available when active is corrupt": async () => {
      const trashed = makeEntry("trash-only", "Readable trash");
      trashed.deletedAt = trashed.updatedAt;
      writeActive([] as ScheduleEntry[]);
      writeTrash([trashed]);
      writeFileSync(storePath, "{ broken");
      writeFileSync(`${storePath}.bak`, "{ also broken");

      const result = await readTrashScheduleStore();
      expect(result.entries.map((entry) => entry.clientId)).toEqual(["trash-only"]);
      expect(result.recovery).toEqual({ state: "ok", writesPaused: false });
    },
  }, setUp));
});
