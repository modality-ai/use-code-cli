import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELETE, GET, POST } from "../route";
import { appendInboxRecord, readStore } from "../../../../../../lib/push-inbox";
import { named } from "../../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const originalHome = process.env.HOME;
const tmpHome = mkdtempSync(join(tmpdir(), "push-inbox-route-"));

beforeEach(() => {
  testEnv.set("HOME", tmpHome);
  rmSync(join(tmpHome, ".use-code-cli", "push-inbox.json"), { force: true });
  rmSync(join(tmpHome, ".use-code-cli", "push-inbox.json.bak"), { force: true });
});

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(tmpHome, { recursive: true, force: true });
});

async function post(body: unknown): Promise<Response> {
  return POST(new Request("http://localhost/my/api/push/inbox", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

describe("GET /my/api/push/inbox", () => {
  it("lists active items newest-first with store-wide counters", async () => {
    const base = Date.now() - 60_000;
    const first = await appendInboxRecord({ title: "first", source: "system" }, base);
    const second = await appendInboxRecord({ title: "second", source: "system" }, base + 1000);
    await POST(new Request("http://localhost/my/api/push/inbox", {
      method: "POST",
      body: JSON.stringify({ action: "read", ids: [first.id] }),
    }));

    const res = await GET(new Request("http://localhost/my/api/push/inbox?status=active&limit=1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.data.items.map((item: any) => item.id)).toEqual([second.id]);
    expect(data.data.nextCursor).toEqual(expect.any(String));
    expect(data.data).toMatchObject({ unreadCount: 1, totalActive: 2, totalTrash: 0 });

    const next = await GET(new Request(`http://localhost/my/api/push/inbox?cursor=${encodeURIComponent(data.data.nextCursor)}`));
    const nextData = await next.json();
    expect(nextData.data.items.map((item: any) => item.id)).toEqual([first.id]);
    expect(nextData.data.nextCursor).toBeNull();
  });

  it("supports trash/all status and rejects bad query params", async () => {
    const one = await appendInboxRecord({ title: "one" }, Date.now());
    await post({ action: "delete", ids: [one.id] });

    const trash = await GET(new Request("http://localhost/my/api/push/inbox?status=trash"));
    expect((await trash.json()).data.items).toHaveLength(1);

    const all = await GET(new Request("http://localhost/my/api/push/inbox?status=all"));
    expect((await all.json()).data.totalTrash).toBe(1);

    for (const url of [
      "http://localhost/my/api/push/inbox?status=oops",
      "http://localhost/my/api/push/inbox?limit=0",
      "http://localhost/my/api/push/inbox?limit=abc",
      "http://localhost/my/api/push/inbox?cursor=not-a-cursor",
    ]) {
      const res = await GET(new Request(url));
      expect(res.status).toBe(400);
      expect((await res.json()).success).toBe(false);
    }
  });
});

describe("POST /my/api/push/inbox", () => {
  it("marks items read/unread and supports all-target forms", async () => {
    const one = await appendInboxRecord({ title: "one" }, Date.now());
    const two = await appendInboxRecord({ title: "two" }, Date.now() + 1);

    const readOne = await post({ action: "read", ids: [one.id] });
    expect(readOne.status).toBe(200);
    expect(await readOne.json()).toEqual({
      success: true,
      data: { action: "read", updated: 1, unreadCount: 1, totalActive: 2, totalTrash: 0 },
    });

    const readAll = await post({ action: "read", all: true });
    expect((await readAll.json()).data).toMatchObject({ updated: 1, unreadCount: 0 });

    const unread = await post({ action: "unread", ids: [one.id, two.id] });
    expect((await unread.json()).data).toMatchObject({ updated: 2, unreadCount: 2 });

    const readByIdsAll = await post({ action: "read", ids: "all" });
    expect((await readByIdsAll.json()).data).toMatchObject({ updated: 2, unreadCount: 0 });
  });

  it("soft-deletes and restores items without touching active items on empty trash", async () => {
    const one = await appendInboxRecord({ title: "one" }, Date.now());
    await appendInboxRecord({ title: "two" }, Date.now() + 1);

    const deleted = await post({ action: "delete", ids: [one.id] });
    expect((await deleted.json()).data).toMatchObject({
      action: "delete", updated: 1, unreadCount: 1, totalActive: 1, totalTrash: 1,
    });

    const restore = await post({ action: "restore", ids: [one.id] });
    expect((await restore.json()).data).toMatchObject({
      action: "restore", updated: 1, unreadCount: 2, totalActive: 2, totalTrash: 0,
    });

    const deleteAll = await post({ action: "delete", ids: "all" });
    expect((await deleteAll.json()).data).toMatchObject({ updated: 2, totalActive: 0, totalTrash: 2 });
  });

  it("hides internal error details when the store cannot be written", async () => {
    const dir = join(tmpHome, ".use-code-cli");
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "not a directory");
    try {
      const res = await post({ action: "read", all: true });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ success: false, error: "inbox store unavailable" });
    } finally {
      rmSync(dir, { force: true });
    }
  });

  it("rejects bad JSON, missing/invalid actions, and invalid ids", async () => {
    const badJson = await POST(new Request("http://localhost/my/api/push/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    }));
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).error).toContain("invalid JSON");

    for (const body of [
      {},
      { action: "nope", ids: ["x"] },
      { action: "read" },
      { action: "read", ids: [] },
      { action: "unread", all: true },
      { action: "restore", ids: "all" },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await res.json()).success).toBe(false);
    }
  });
});

describe("DELETE /my/api/push/inbox", () => {
  it("empties the trash only, and only when trash=1 is given", async () => {
    await named("empties notification trash only and leaves active items intact", async () => {
      const trashed = await appendInboxRecord({ title: "trashed" }, Date.now());
      const active = await appendInboxRecord({ title: "active" }, Date.now() + 1);
      await post({ action: "delete", ids: [trashed.id] });

      const res = await DELETE(new Request("http://localhost/my/api/push/inbox?trash=1", { method: "DELETE" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        data: { removed: 1, unreadCount: 1, totalActive: 1, totalTrash: 0 },
      });

      const store = await readStore();
      expect(store.entries.map((entry) => entry.id)).toEqual([active.id]);
    });
    await named("requires trash=1", async () => {
      const res = await DELETE(new Request("http://localhost/my/api/push/inbox", { method: "DELETE" }));
      expect(res.status).toBe(400);
      expect((await res.json())).toMatchObject({ success: false, error: "trash=1 required" });
    });
  });
});
