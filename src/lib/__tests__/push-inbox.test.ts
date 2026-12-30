import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendInboxRecord,
  emptyNotificationTrash,
  getInboxCounts,
  listInbox,
  markRead,
  markUnread,
  PUSH_INBOX_MAX_ENTRIES,
  readStore,
  restoreFromTrash,
  softDelete,
  type PushInboxItem,
} from "../push-inbox";
import { uploadsDir } from "../uploads";
import { named } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv("PUSH_INBOX_ALLOWED_ORIGINS");

// S6: these are deleted outright in tests (not restored); the values they had
// (normally unset) come back after this file, also on a machine where they are set.


// HOME is resolved per call by the store; a temp dir keeps every file this
// suite touches away from the real ~/.use-code-cli (shared with dev servers).
const originalHome = process.env.HOME;
const originalUploadsDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
const tmpHome = mkdtempSync(join(tmpdir(), "push-inbox-"));
const stateDir = join(tmpHome, ".use-code-cli");
const storeFile = join(stateDir, "push-inbox.json");

beforeEach(() => {
  testEnv.set("HOME", tmpHome);
  testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(tmpHome, "uploads"));
  rmSync(storeFile, { force: true });
  rmSync(`${storeFile}.bak`, { force: true });
  testEnv.unset("PUSH_INBOX_ALLOWED_ORIGINS");
});

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  if (originalUploadsDir === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
  else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", originalUploadsDir);
  rmSync(tmpHome, { recursive: true, force: true });
});

function seed(entries: PushInboxItem[]): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(storeFile, JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    entries,
  }, null, 2));
}

const BASE = Date.now() - 60_000;

function item(id: string, createdAt: number, overrides: Partial<PushInboxItem> = {}): PushInboxItem {
  return {
    id,
    title: `title-${id}`,
    source: "system",
    createdAt,
    payloadVersion: 1,
    ...overrides,
  };
}

describe("push-inbox store", () => {
  it("reads a missing or empty store as empty without throwing", async () => {
    expect(await readStore()).toEqual({
      version: 1,
      updatedAt: new Date(0).toISOString(),
      entries: [],
    });
    expect(await listInbox()).toEqual({
      items: [],
      nextCursor: null,
      unreadCount: 0,
      totalActive: 0,
      totalTrash: 0,
    });
    expect(await getInboxCounts()).toEqual({ unreadCount: 0, totalActive: 0, totalTrash: 0 });

    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storeFile, "   \n");
    expect((await readStore()).entries).toEqual([]);
  });

  it("appends a validated record with defaults and persists the documented shape", async () => {
    const image = join(uploadsDir(), "pic.png");
    mkdirSync(uploadsDir(), { recursive: true });
    writeFileSync(image, "x");
    const record = await appendInboxRecord({
      title: "  Schedule ran  ",
      body: "done",
      image,
      url: "/my/schedule",
      source: "schedule",
    }, 1000);

    expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.title).toBe("Schedule ran");
    expect(record.body).toBe("done");
    expect(record.image).toBe(image);
    expect(record.url).toBe("/my/schedule");
    expect(record.source).toBe("schedule");
    expect(record.createdAt).toBe(1000);
    expect(record.payloadVersion).toBe(1);
    expect(record.readAt).toBeUndefined();
    expect(record.deletedAt).toBeUndefined();

    const stored = JSON.parse(readFileSync(storeFile, "utf8"));
    expect(stored.version).toBe(1);
    expect(typeof stored.updatedAt).toBe("string");
    expect(stored.entries).toEqual([record]);
  });

  it("sanitizes title/body/source/url/image and redacts token-like text", async () => {
    const record = await appendInboxRecord({
      title: "   ",
      body: `secret ?token=abc123 here ${"x".repeat(5000)}`,
      image: "/etc/passwd",
      url: "https://evil.example/steal",
      source: "not-a-source",
    }, 1000);

    expect(record.title).toBe("Notification");
    expect(record.body?.length).toBe(4096);
    expect(record.body).not.toContain("abc123");
    expect(record.image).toBeUndefined();
    expect(record.url).toBeUndefined();
    expect(record.source).toBe("unknown");

    // Absolute origins are only trusted when explicitly allowlisted.
    testEnv.set("PUSH_INBOX_ALLOWED_ORIGINS", "https://example.com");
    const allowed = await appendInboxRecord({ title: "link", url: "https://example.com/my/trash" }, 2000);
    expect(allowed.url).toBe("https://example.com/my/trash");
  });

  it("lists newest-first in pages, with an opaque cursor and store-wide counters", async () => {
    await named("lists newest-first with an opaque cursor and store-wide counters", async () => {
      const ids: string[] = ["a".repeat(36), "b".repeat(36), "c".repeat(36), "d".repeat(36), "e".repeat(36)];
      seed(ids.map((id, index) => item(id, BASE + index)));

      const first = await listInbox({ limit: 2 });
      expect(first.items.map((entry) => entry.id)).toEqual([ids[4]!, ids[3]!]);
      expect(first.nextCursor).not.toBeNull();
      expect(first).toMatchObject({ unreadCount: 5, totalActive: 5, totalTrash: 0 });

      const second = await listInbox({ limit: 2, cursor: first.nextCursor! });
      expect(second.items.map((entry) => entry.id)).toEqual([ids[2]!, ids[1]!]);

      const third = await listInbox({ limit: 2, cursor: second.nextCursor! });
      expect(third.items.map((entry) => entry.id)).toEqual([ids[0]!]);
      expect(third.nextCursor).toBeNull();

      await expect(listInbox({ cursor: "not-a-cursor" })).rejects.toThrow("invalid inbox cursor");
    });
    await named("continues pagination past ids that are not UUIDs", async () => {
      seed([item("legacy-id:1", BASE), item("legacy-id:2", BASE + 1)]);

      const first = await listInbox({ limit: 1 });
      expect(first.items.map((entry) => entry.id)).toEqual(["legacy-id:2"]);

      const second = await listInbox({ limit: 1, cursor: first.nextCursor! });
      expect(second.items.map((entry) => entry.id)).toEqual(["legacy-id:1"]);
      expect(second.nextCursor).toBeNull();
    });
  });

  it("drops the backup snapshot when a commit removes entries", async () => {
    const one = await appendInboxRecord({ title: "one" }, BASE);
    await appendInboxRecord({ title: "two" }, BASE + 1);
    await markRead([one.id], BASE + 2);
    expect(existsSync(`${storeFile}.bak`)).toBe(true);

    await softDelete([one.id], BASE + 3);
    await emptyNotificationTrash();

    expect(existsSync(`${storeFile}.bak`)).toBe(false);
    expect(readFileSync(storeFile, "utf8")).not.toContain("title-one");
  });

  it("marks active items read and unread, including all", async () => {
    const one = await appendInboxRecord({ title: "one" }, BASE);
    const two = await appendInboxRecord({ title: "two" }, BASE + 1000);

    expect(await markRead([one.id], BASE + 2000)).toBe(1);
    expect((await listInbox()).unreadCount).toBe(1);
    expect((await readStore()).entries.find((entry) => entry.id === one.id)?.readAt).toBe(BASE + 2000);
    expect(await markRead([one.id], BASE + 3000)).toBe(0);

    expect(await markRead({ all: true }, BASE + 4000)).toBe(1);
    expect(await getInboxCounts()).toEqual({ unreadCount: 0, totalActive: 2, totalTrash: 0 });

    expect(await markUnread([one.id])).toBe(1);
    expect(await getInboxCounts()).toEqual({ unreadCount: 1, totalActive: 2, totalTrash: 0 });
    expect(await markUnread([two.id])).toBe(1);
    expect((await listInbox()).items.every((entry) => entry.readAt === null)).toBe(true);
  });

  it("soft-deletes into trash, restores as unread, and empties trash only", async () => {
    const one = await appendInboxRecord({ title: "one" }, BASE);
    const two = await appendInboxRecord({ title: "two" }, BASE + 1000);
    await markRead([one.id], BASE + 2000);

    expect(await softDelete([one.id], BASE + 3000)).toBe(1);
    expect((await listInbox()).items.map((entry) => entry.id)).toEqual([two.id]);
    expect((await listInbox({ status: "trash" })).items.map((entry) => entry.id)).toEqual([one.id]);
    expect(await getInboxCounts()).toEqual({ unreadCount: 1, totalActive: 1, totalTrash: 1 });

    expect(await restoreFromTrash([one.id])).toBe(1);
    expect(await getInboxCounts()).toEqual({ unreadCount: 2, totalActive: 2, totalTrash: 0 });

    expect(await softDelete({ all: true }, BASE + 4000)).toBe(2);
    expect(await emptyNotificationTrash()).toBe(2);
    expect(await readStore()).toMatchObject({ entries: [] });
    expect(await emptyNotificationTrash()).toBe(0);
  });

  it("prunes by age and count on append, never the just-created item", async () => {
    const now = Date.now();
    const old = item("1".repeat(36), now - 31 * 24 * 60 * 60 * 1000);
    const fresh = item("2".repeat(36), now - 1000);
    seed([old, fresh]);
    await appendInboxRecord({ title: "new" }, now);
    const afterAge = await readStore();
    expect(afterAge.entries.map((entry) => entry.title)).not.toContain(old.title);
    expect(afterAge.entries.map((entry) => entry.title)).toContain(fresh.title);
    expect(afterAge.entries.some((entry) => entry.title === "new")).toBe(true);

    const many = Array.from({ length: PUSH_INBOX_MAX_ENTRIES }, (_, index) =>
      item(String(index + 1).padStart(36, "0"), now + 10_000 + index));
    seed(many);
    const newest = await appendInboxRecord({ title: "protected" }, now);
    const afterCap = await readStore();
    expect(afterCap.entries).toHaveLength(PUSH_INBOX_MAX_ENTRIES);
    expect(afterCap.entries.some((entry) => entry.id === newest.id)).toBe(true);
    expect(afterCap.entries.some((entry) => entry.id === many[0]!.id)).toBe(false);
  });

  it("treats corrupt, wrong-version, and invalid-entry stores as empty or filtered", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(storeFile, "{not json");
    expect((await readStore()).entries).toEqual([]);
    expect((await listInbox()).items).toEqual([]);

    seed([item("valid".padEnd(36, "0"), 1000)]);
    writeFileSync(storeFile, JSON.stringify({
      version: 2,
      updatedAt: new Date().toISOString(),
      entries: (await readStore()).entries,
    }));
    expect((await readStore()).entries).toEqual([]);

    seed([
      item("valid".padEnd(36, "0"), 1000, { image: "/etc/passwd", url: "https://evil.example" }),
      { ...item("bad".padEnd(36, "0"), 1000), id: 123 as unknown as string },
      item("missing-epoch".padEnd(36, "0"), Number.NaN),
    ]);
    const entries = (await readStore()).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.image).toBeUndefined();
    expect(entries[0]!.url).toBeUndefined();
  });

  it("serializes concurrent appends under the file lock", async () => {
    const records = await Promise.all(
      Array.from({ length: 8 }, (_, index) => appendInboxRecord({ title: `n${index}` }, 1000 + index)),
    );
    expect(new Set(records.map((record) => record.id)).size).toBe(8);
    expect((await readStore()).entries).toHaveLength(8);
    expect((await listInbox()).items).toHaveLength(8);
  });
});
