import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleStore, scheduleTrashStore } from "../../../../../lib/stores/schedule-store";
import { todayKey } from "../../../../../lib/schedule-date";
import { DELETE, GET, PATCH, POST } from "../route";
import { named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "schedule-api-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);
const stateDir = join(testHome, ".use-code-cli");

const today = todayKey();

function draftPayload(id = "local-1", whatToDo = "Evening walk", targetDate = today) {
  return {
    id,
    whatToDo,
    kind: "once",
    project: "alpha",
    targetDate,
    item: {
      id,
      sessionIdOrName: "alpha",
      whatToDo,
      time: "18:00",
      kind: "once",
      cadence: "Today only",
      days: [0],
      completed: false,
      href: "/my/project/alpha",
    },
  };
}

const request = (method: string, body?: unknown): Request =>
  new Request("http://localhost/my/api/schedule", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json" },
  });

async function getPayload(url = "http://localhost/my/api/schedule") {
  return (await GET(new Request(url))).json();
}

async function createTrashedEntry(clientId = "trash-1", whatToDo = "Trashed walk") {
  const created = await POST(request("POST", draftPayload(clientId, whatToDo)));
  const entry = (await created.json()).data;
  const deleted = await DELETE(new Request(
    `http://localhost/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`,
    { method: "DELETE" },
  ));
  expect(deleted.status).toBe(200);
  return entry;
}

const reset = () => rmSync(stateDir, { recursive: true, force: true });
beforeEach(reset);

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

describe("GET /my/api/schedule (domain 1 only)", () => {
  it("returns an empty schedule and a healthy recovery flag", async () => {
    const response = await GET(new Request("http://localhost/my/api/schedule"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.items).toEqual([]);
    expect(payload.data.routines).toEqual([]);
    expect(payload.data.recovery).toEqual({ state: "ok", writesPaused: false });
  });

  it("transcript projections never appear in a payload and are never stored", async () => {
    await named("returns only store entries; transcript projections never appear", async () => {
      await POST(request("POST", draftPayload()));
      const payload = await getPayload();
      expect(payload.data.items).toHaveLength(1);
      expect(payload.data.items[0].whatToDo).toBe("Evening walk");
      expect(payload.data.items.some((item: { id: string }) => item.id.startsWith("claude:"))).toBe(false);
      expect(payload.data).not.toHaveProperty("loops");
      expect(payload.data).not.toHaveProperty("monitors");
    });
    reset();
    await named("never persists transcript projections", async () => {
      await POST(request("POST", draftPayload()));
      await getPayload();
      const raw = readFileSync(scheduleStore.path(), "utf8");
      expect(raw).not.toContain("claude:");
      expect(raw).not.toContain('"loops"');
      expect(raw).not.toContain('"monitors"');
    });
    reset();
    await named("never returns transcript projection fields in the detail payload", async () => {
      const created = await POST(request("POST", draftPayload("detail-3", "Projection-free walk")));
      const { id } = (await created.json()).data;
      const payload = await getPayload(`http://localhost/my/api/schedule?id=${id}`);
      expect(Object.keys(payload.data).sort()).toEqual(["entry", "notesHtml", "recovery"]);
      expect(payload.data.entry).not.toHaveProperty("loops");
      expect(payload.data.entry).not.toHaveProperty("monitors");
      expect(payload.data.entry).not.toHaveProperty("source");
      expect(payload.data.entry).not.toHaveProperty("readOnly");
    });
  });

  it("returns active entries from every date for all=1 and excludes trash", async () => {
    await POST(request("POST", draftPayload("all-1", "Older walk", "2026-11-20")));
    await POST(request("POST", draftPayload("all-2", "Newer walk", "2026-11-25")));
    await createTrashedEntry("all-trash", "Trashed walk");

    const payload = await getPayload("http://localhost/my/api/schedule?all=1");
    expect(payload.success).toBe(true);
    expect(payload.data.count).toBe(2);
    expect(payload.data.entries).toHaveLength(2);
    expect(payload.data.entries.every((entry: { deletedAt: string | null }) => entry.deletedAt === null)).toBe(true);
    expect(payload.data.entries.map((entry: { endsOn: string }) => entry.endsOn).sort())
      .toEqual(["2026-11-20", "2026-11-25"]);
    expect(payload.data.entries.map((entry: { whatToDo: string }) => entry.whatToDo).sort())
      .toEqual(["Newer walk", "Older walk"]);
    expect(payload.data.recovery).toEqual({ state: "ok", writesPaused: false });
    expect(payload.data).not.toHaveProperty("items");
  });

  it("a corrupt store is reported, never overwritten, and refuses writes", async () => {
    await named("reports corruption without overwriting the file", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "{ broken");
      const payload = await getPayload();
      expect(payload.data.items).toEqual([]);
      expect(payload.data.recovery).toEqual({ state: "corrupt", writesPaused: true });
      expect(readFileSync(scheduleStore.path(), "utf8")).toBe("{ broken");
    });
    reset();
    await named("refuses writes while the store is corrupt", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "garbage");
      const response = await POST(request("POST", draftPayload()));
      expect(response.status).toBe(503);
    });
  });

  it("by id: the entry; 404 when missing, or in the trash without includeTrashed=1", async () => {
    await named("returns an entry and recovery by id", async () => {
      const created = await POST(request("POST", draftPayload("detail-1", "Detail walk")));
      expect(created.status).toBe(201);
      const { id } = (await created.json()).data;
      const payload = await getPayload(`http://localhost/my/api/schedule?id=${id}`);
      expect(payload.success).toBe(true);
      expect(payload.data.entry.id).toBe(id);
      expect(payload.data.entry.whatToDo).toBe("Detail walk");
      expect(payload.data.entry).not.toHaveProperty("title");
      expect(payload.data.recovery).toEqual({ state: "ok", writesPaused: false });
    });
    reset();
    await named("returns 404 for a missing id", async () => {
      const response = await GET(new Request("http://localhost/my/api/schedule?id=missing"));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ success: false, error: "not found" });
    });
    reset();
    await named("returns a trashed entry with includeTrashed=1 and 404 otherwise", async () => {
      const entry = await createTrashedEntry("detail-trash");
      const response = await GET(new Request(
        `http://localhost/my/api/schedule?id=${encodeURIComponent(entry.id)}&includeTrashed=1`,
      ));
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.data.entry.id).toBe(entry.id);
      expect(payload.data.entry.deletedAt).toBeTruthy();
      expect(payload.data.recovery).toEqual({ state: "ok", writesPaused: false });
      expect((await GET(new Request(`http://localhost/my/api/schedule?id=${entry.id}`))).status).toBe(404);
      expect((await GET(new Request("http://localhost/my/api/schedule?id=missing&includeTrashed=1"))).status).toBe(404);
    });
  });

  it("lists trashed entries with trash=1 without a date payload or projections", async () => {
    await createTrashedEntry("list-trash-a", "A");
    await createTrashedEntry("list-trash-b", "B");
    await POST(request("POST", draftPayload("list-active", "Active")));

    const response = await GET(new Request("http://localhost/my/api/schedule?trash=1"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.count).toBe(2);
    expect(payload.data.entries).toHaveLength(2);
    expect(payload.data.recovery.state).toBe("ok");
    expect(payload.data).not.toHaveProperty("date");
    expect(payload.data).not.toHaveProperty("items");
    expect(payload.data).not.toHaveProperty("routines");
    expect(payload.data).not.toHaveProperty("loops");
    expect(payload.data).not.toHaveProperty("monitors");
  });
});

describe("POST /my/api/schedule", () => {
  it("rejects invalid payloads", async () => {
    const response = await POST(request("POST", { id: "x", whatToDo: "garbage" }));
    expect(response.status).toBe(400);
  });

  it("strips system-owned sessionId and dispatches from a full-entry body", async () => {
    const created = await POST(request("POST", draftPayload("full-entry")));
    const entry = (await created.json()).data;
    const tampered = {
      ...entry,
      clientId: null,
      sessionId: "hijacked",
      dispatches: {
        [`${today}T18:00`]: {
          state: "sent",
          at: new Date().toISOString(),
          sessionId: "hijacked",
          attempts: 1,
        },
      },
    };

    const response = await POST(request("POST", tampered));
    expect(response.status).toBe(201);

    const stored = (await getPayload(
      `http://localhost/my/api/schedule?id=${encodeURIComponent(entry.id)}`,
    )).data.entry;
    expect(stored.sessionId).toBeNull();
    expect(stored.dispatches).toEqual({});
  });

  it("persists the form payload once, also when the same clientId is sent again", async () => {
    await named("accepts the current form payload and persists it", async () => {
      const response = await POST(request("POST", draftPayload()));
      expect(response.status).toBe(201);
      const payload = await response.json();
      expect(payload.data.clientId).toBe("local-1");
      expect(payload.data.origin).toBe("user");

      const stored = JSON.parse(readFileSync(scheduleStore.path(), "utf8"));
      expect(stored.entries).toHaveLength(1);
    });
    reset();
    await named("is idempotent for a replayed clientId", async () => {
      await POST(request("POST", draftPayload()));
      const second = await POST(request("POST", draftPayload()));
      expect(second.status).toBe(200);
      expect((await getPayload()).data.items).toHaveLength(1);
    });
  });
});

describe("PATCH /my/api/schedule", () => {
  it("toggles a completion with a matching token", async () => {
    await POST(request("POST", draftPayload()));
    const item = (await getPayload()).data.items[0];
    const response = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: item.updatedAt,
      patch: { completed: { date: today, value: true } },
    }));
    expect(response.status).toBe(200);
    expect((await getPayload()).data.items[0].completed).toBe(true);
  });

  it("saves notes, blank as null, with their markdown html, and rejects another type", async () => {
    await named("saves notes, normalizes blank to null, and rejects an invalid notes type", async () => {
      await POST(request("POST", draftPayload()));
      const item = (await getPayload()).data.items[0];

      const saved = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: item.updatedAt,
        patch: { notes: "  Bring shoes  " },
      }));
      expect(saved.status).toBe(200);
      const savedEntry = (await saved.json()).data;
      expect(savedEntry.notes).toBe("Bring shoes");

      const detail = (await getPayload(
        `http://localhost/my/api/schedule?id=${encodeURIComponent(item.id)}`,
      )).data.entry;
      expect(detail.notes).toBe("Bring shoes");

      const cleared = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: savedEntry.updatedAt,
        patch: { notes: "   " },
      }));
      expect(cleared.status).toBe(200);
      const clearedEntry = (await cleared.json()).data;
      expect(clearedEntry.notes).toBeNull();

      const explicitNull = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: clearedEntry.updatedAt,
        patch: { notes: null },
      }));
      expect(explicitNull.status).toBe(200);
      expect((await explicitNull.json()).data.notes).toBeNull();

      const invalid = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: clearedEntry.updatedAt,
        patch: { notes: 42 },
      }));
      expect(invalid.status).toBe(400);
    });
    reset();
    await named("derives markdown html for notes", async () => {
      await POST(request("POST", draftPayload()));
      const item = (await getPayload()).data.items[0];
      const markdown = "**bold**\n\n- a\n- b\n\n`code`\n\n[link](https://example.com)";
      const saved = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: item.updatedAt,
        patch: { notes: markdown },
      }));
      expect(saved.status).toBe(200);
      const body = await saved.json();
      expect(body.notesHtml).toContain("<strong>bold</strong>");
      expect(body.notesHtml).toContain("<li>a</li>");
      expect(body.notesHtml).toContain("<code>code</code>");
      expect(body.notesHtml).toContain('href="https://example.com"');

      const detail = (await getPayload(
        `http://localhost/my/api/schedule?id=${encodeURIComponent(item.id)}`,
      )).data;
      expect(detail.notesHtml).toBe(body.notesHtml);
    });
  });

  it("rejects a sessionId patch and leaves the stored value unchanged", async () => {
    await POST(request("POST", draftPayload()));
    const item = (await getPayload()).data.items[0];
    const detailUrl = `http://localhost/my/api/schedule?id=${encodeURIComponent(item.id)}`;
    const before = (await getPayload(detailUrl)).data.entry;
    expect(before.sessionId).toBeNull();

    const rejected = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: before.updatedAt,
      patch: { sessionId: "hijacked" },
    }));
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toBe("invalid patch");

    const mixed = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: before.updatedAt,
      patch: { whatToDo: "Changed", sessionId: null },
    }));
    expect(mixed.status).toBe(400);

    const dispatchesRejected = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: before.updatedAt,
      patch: { dispatches: {} },
    }));
    expect(dispatchesRejected.status).toBe(400);
    expect((await dispatchesRejected.json()).error).toBe("invalid patch");

    const after = (await getPayload(detailUrl)).data.entry;
    expect(after.sessionId).toBeNull();
    expect(after.whatToDo).toBe("Evening walk");

    const allowed = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: after.updatedAt,
      patch: { whatToDo: "Evening stroll" },
    }));
    expect(allowed.status).toBe(200);
    expect((await allowed.json()).data.whatToDo).toBe("Evening stroll");
  });

  describe("cron patch", () => {
    function routineDraft(id = "routine-1") {
      const base = draftPayload(id, "Morning review");
      return {
        ...base,
        kind: "routine",
        item: { ...base.item, kind: "routine", time: "09:00", cadence: "Every day", days: [0, 1, 2, 3, 4, 5, 6] },
        routine: {
          whatToDo: "Morning review",
          href: "/my/project/alpha",
          sessionIdOrName: "alpha",
          time: "09:00",
          cadence: "Every day",
          days: [0, 1, 2, 3, 4, 5, 6],
          cron: "0 9 * * *",
        },
      };
    }

    async function createEntry(body: unknown) {
      const created = await POST(request("POST", body));
      expect(created.status).toBe(201);
      return (await created.json()).data;
    }

    const patchCron = (entry: { id: string; updatedAt: string }, cron: unknown) =>
      PATCH(request("PATCH", { id: entry.id, expectedUpdatedAt: entry.updatedAt, patch: { cron } }));

    const detail = async (id: string) =>
      (await getPayload(`http://localhost/my/api/schedule?id=${encodeURIComponent(id)}`)).data.entry;

    it("changes a routine's cron, normalizes whitespace, and persists it", async () => {
      const entry = await createEntry(routineDraft());
      expect(entry.timing.cron).toBe("0 9 * * *");

      const response = await patchCron(entry, "  30   7 * * 1-5 ");
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.timing).toEqual({ ...entry.timing, cron: "30 7 * * 1-5" });
      expect(body).toHaveProperty("notesHtml");
      expect((await detail(entry.id)).timing.cron).toBe("30 7 * * 1-5");
    });

    it("rejects empty, invalid, non-string, and 6-field crons without changing the entry", async () => {
      const entry = await createEntry(routineDraft());
      for (const cron of ["", "   ", "not a cron", "61 9 * * *", "0 9 * *", "0 0 9 * * *", 9, null]) {
        const response = await patchCron(entry, cron);
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe("invalid patch");
      }
      const after = await detail(entry.id);
      expect([after.timing.cron, after.updatedAt]).toEqual(["0 9 * * *", entry.updatedAt]);
    });

    it("lets a once entry change its time but refuses a cron that leaves its date", async () => {
      const entry = await createEntry(draftPayload("once-1", "Evening walk", "2030-03-05"));
      expect([entry.timing.cron, entry.endsOn]).toEqual(["0 18 5 3 *", "2030-03-05"]);

      for (const cron of ["0 18 * * *", "0 18 6 3 *", "0 18 5 3 1"]) {
        const response = await patchCron(entry, cron);
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("must keep its date");
      }
      expect((await detail(entry.id)).timing.cron).toBe("0 18 5 3 *");

      const retimed = await patchCron(entry, "45 7 5 3 *");
      expect(retimed.status).toBe(200);
      const updated = (await retimed.json()).data;
      expect([updated.timing.kind, updated.timing.cron, updated.endsOn]).toEqual(["once", "45 7 5 3 *", "2030-03-05"]);
    });

    it("still rejects sessionId and dispatches next to a cron change", async () => {
      const entry = await createEntry(routineDraft());
      for (const extra of [{ sessionId: "hijacked" }, { dispatches: {} }]) {
        const response = await PATCH(request("PATCH", {
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { cron: "0 10 * * *", ...extra },
        }));
        expect(response.status).toBe(400);
      }
      expect((await detail(entry.id)).timing.cron).toBe("0 9 * * *");
    });
  });

  it("a stale token is 409 with the current entry; an unknown id is 404", async () => {
    await named("returns 409 with the current entry on a stale token", async () => {
      await POST(request("POST", draftPayload()));
      const item = (await getPayload()).data.items[0];
      const response = await PATCH(request("PATCH", {
        id: item.id,
        expectedUpdatedAt: "stale",
        patch: { completed: { date: today, value: true } },
      }));
      expect(response.status).toBe(409);
      const payload = await response.json();
      expect(payload.data.id).toBe(item.id);
    });
    reset();
    await named("returns 404 for an unknown id", async () => {
      const response = await PATCH(request("PATCH", {
        id: "sched_missing",
        expectedUpdatedAt: "x",
        patch: { enabled: false },
      }));
      expect(response.status).toBe(404);
    });
  });

  it("restores a trashed entry whole; refuses an active one, a mixed patch and a stale token", async () => {
    await named("restores a trashed entry and preserves its fields", async () => {
      const entry = await createTrashedEntry("restore-1");
      const trashed = (await getPayload(
        `http://localhost/my/api/schedule?id=${entry.id}&includeTrashed=1`,
      )).data.entry;

      const response = await PATCH(request("PATCH", {
        id: entry.id,
        expectedUpdatedAt: trashed.updatedAt,
        patch: { restore: true },
      }));
      expect(response.status).toBe(200);
      const restored = (await response.json()).data;
      expect(restored.deletedAt).toBeNull();
      expect(restored.clientId).toBe("restore-1");
      expect(restored.completions).toEqual(trashed.completions);
      expect((await getPayload(`http://localhost/my/api/schedule?id=${entry.id}`)).data.entry.id).toBe(entry.id);
    });
    reset();
    await named("rejects invalid restore patches, active entries, and stale tokens", async () => {
      await POST(request("POST", draftPayload("active-restore")));
      const active = (await getPayload()).data.items[0];
      const invalid = await PATCH(request("PATCH", {
        id: active.id,
        expectedUpdatedAt: active.updatedAt,
        patch: { restore: "yes" },
      }));
      expect(invalid.status).toBe(400);
      const mixed = await PATCH(request("PATCH", {
        id: active.id,
        expectedUpdatedAt: active.updatedAt,
        patch: { restore: true, whatToDo: "mixed" },
      }));
      expect(mixed.status).toBe(400);
      const notTrashed = await PATCH(request("PATCH", {
        id: active.id,
        expectedUpdatedAt: active.updatedAt,
        patch: { restore: true },
      }));
      expect(notTrashed.status).toBe(404);

      const trashedEntry = await createTrashedEntry("restore-stale");
      const stale = await PATCH(request("PATCH", {
        id: trashedEntry.id,
        expectedUpdatedAt: "stale",
        patch: { restore: true },
      }));
      expect(stale.status).toBe(409);
    });
  });
});

describe("DELETE /my/api/schedule", () => {
  it("soft-deletes with a matching token, and requires id and token", async () => {
    await named("soft-deletes with a matching token", async () => {
      await POST(request("POST", draftPayload()));
      const item = (await getPayload()).data.items[0];
      const response = await DELETE(new Request(
        `http://localhost/my/api/schedule?id=${encodeURIComponent(item.id)}&expectedUpdatedAt=${encodeURIComponent(item.updatedAt)}`,
        { method: "DELETE" },
      ));
      expect(response.status).toBe(200);
      expect((await getPayload()).data.items).toEqual([]);
    });
    reset();
    await named("requires an id and token", async () => {
      expect((await DELETE(new Request("http://localhost/my/api/schedule", { method: "DELETE" }))).status).toBe(400);
    });
  });

  it("permanently deletes a trashed entry after a token check", async () => {
    const trashedEntry = await createTrashedEntry("perm-1");
    const activeResponse = await POST(request("POST", draftPayload("perm-active")));
    const active = (await activeResponse.json()).data;
    const trashed = (await getPayload(
      `http://localhost/my/api/schedule?id=${trashedEntry.id}&includeTrashed=1`,
    )).data.entry;

    const notTrashed = await DELETE(new Request(
      `http://localhost/my/api/schedule?id=${active.id}&expectedUpdatedAt=${encodeURIComponent(active.updatedAt)}&permanent=1`,
      { method: "DELETE" },
    ));
    expect(notTrashed.status).toBe(404);

    const stale = await DELETE(new Request(
      `http://localhost/my/api/schedule?id=${trashedEntry.id}&expectedUpdatedAt=stale&permanent=1`,
      { method: "DELETE" },
    ));
    expect(stale.status).toBe(409);

    const response = await DELETE(new Request(
      `http://localhost/my/api/schedule?id=${trashedEntry.id}&expectedUpdatedAt=${encodeURIComponent(trashed.updatedAt)}&permanent=1`,
      { method: "DELETE" },
    ));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ removed: true, id: trashedEntry.id });
    expect((await GET(new Request(
      `http://localhost/my/api/schedule?id=${trashedEntry.id}&includeTrashed=1`,
    ))).status).toBe(404);
    expect((await getPayload()).data.items.map((item: { id: string }) => item.id)).toEqual([active.id]);
  });

  it("empties trash idempotently and returns the removed count", async () => {
    await createTrashedEntry("empty-1");
    await createTrashedEntry("empty-2");
    await POST(request("POST", draftPayload("empty-active")));

    const first = await DELETE(new Request("http://localhost/my/api/schedule?trash=1", { method: "DELETE" }));
    expect(first.status).toBe(200);
    expect((await first.json()).data.removed).toBe(2);

    const second = await DELETE(new Request("http://localhost/my/api/schedule?trash=1", { method: "DELETE" }));
    expect((await second.json()).data.removed).toBe(0);
    expect((await getPayload()).data.items).toHaveLength(1);
    expect((await GET(new Request("http://localhost/my/api/schedule?trash=1"))).status).toBe(200);
  });
});

describe("operation-scoped recovery across the split stores", () => {
  it("a corrupt store blocks only the operations that need it", async () => {
    await named("keeps active-only reads healthy and blocks cross-store writes when trash is corrupt", async () => {
      const created = await POST(request("POST", draftPayload("scope-active", "Active")));
      const entry = (await created.json()).data;

      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleTrashStore.path(), "{ broken");
      writeFileSync(`${scheduleTrashStore.path()}.bak`, "{ also broken");

      const active = await GET(new Request("http://localhost/my/api/schedule"));
      expect(active.status).toBe(200);
      expect((await active.json()).data.recovery).toEqual({ state: "ok", writesPaused: false });

      const removal = await DELETE(new Request(
        `http://localhost/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`,
        { method: "DELETE" },
      ));
      expect(removal.status).toBe(503);
    });
    reset();
    await named("keeps trash-only reads healthy and blocks restore when active is corrupt", async () => {
      const trashedEntry = await createTrashedEntry("scope-trash");
      const trashed = (await getPayload(
        `http://localhost/my/api/schedule?id=${trashedEntry.id}&includeTrashed=1`,
      )).data.entry;

      mkdirSync(stateDir, { recursive: true });
      writeFileSync(scheduleStore.path(), "{ broken");
      writeFileSync(`${scheduleStore.path()}.bak`, "{ also broken");

      const trash = await GET(new Request("http://localhost/my/api/schedule?trash=1"));
      expect(trash.status).toBe(200);
      expect((await trash.json()).data.recovery).toEqual({ state: "ok", writesPaused: false });

      const restore = await PATCH(request("PATCH", {
        id: trashedEntry.id,
        expectedUpdatedAt: trashed.updatedAt,
        patch: { restore: true },
      }));
      expect(restore.status).toBe(503);
    });
  });
});
