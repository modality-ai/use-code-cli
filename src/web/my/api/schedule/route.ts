import { buildScheduleData } from "../../../../lib/schedule";
import {
  deleteEntryPermanentlyFromTrash,
  emptyTrashStore,
  entryFromDraft,
  findByClientId,
  isScheduleDraft,
  isScheduleEntry,
  moveEntryToTrash,
  mutateActiveScheduleStore,
  readActiveScheduleStore,
  readTrashScheduleStore,
  restoreEntryFromTrash,
  ScheduleStoreCorruptError,
  serverTimeZone,
} from "../../../../lib/schedule-store";

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function err(error: unknown, status = 500): Response {
  return json(
    { success: false, error: error instanceof Error ? error.message : String(error) },
    status,
  );
}

function storeError(error: unknown): Response {
  if (error instanceof ScheduleStoreCorruptError) return err(error, 503);
  return err(error);
}

function readDate(request: Request): Date {
  const value = new URL(request.url).searchParams.get("date");
  if (!value) return new Date();
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

async function schedulePayload(request: Request) {
  const store = await readActiveScheduleStore();
  return {
    ...buildScheduleData(store.entries, readDate(request)),
    recovery: store.recovery,
  };
}

interface SchedulePatch {
  whatToDo?: string;
  enabled?: boolean;
  completed?: { date: string; value: boolean };
  restore?: true;
}

function validatePatch(patch: unknown): SchedulePatch | null {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const record = patch as Record<string, unknown>;
  const out: SchedulePatch = {};
  if ("whatToDo" in record) {
    if (typeof record.whatToDo !== "string" || record.whatToDo.trim() === "") return null;
    out.whatToDo = record.whatToDo.trim();
  }
  if ("enabled" in record) {
    if (typeof record.enabled !== "boolean") return null;
    out.enabled = record.enabled;
  }
  if ("completed" in record) {
    const completed = record.completed as Record<string, unknown> | null;
    if (!completed || typeof completed !== "object" || Array.isArray(completed)) return null;
    const date = completed.date;
    const value = completed.value;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (typeof value !== "boolean") return null;
    out.completed = { date, value };
  }
  if ("restore" in record) {
    if (record.restore !== true) return null;
    out.restore = true;
  }
  if (out.restore && Object.keys(out).length > 1) return null;
  return Object.keys(out).length > 0 ? out : null;
}

// Domain 1 only. Transcript loops/monitors are served by /my/api/loops and
// /my/api/monitors so no single response merges the three domains.
export async function GET(request: Request): Promise<Response> {
  try {
    const params = new URL(request.url).searchParams;
    const id = params.get("id");
    if (id) {
      const includeTrashed = params.get("includeTrashed") === "1";
      const store = includeTrashed
        ? await readTrashScheduleStore()
        : await readActiveScheduleStore();
      const entry = store.entries.find((candidate) =>
        candidate.id === id &&
        (includeTrashed ? candidate.deletedAt !== null : candidate.deletedAt === null));
      if (!entry) return json({ success: false, error: "not found" }, 404);
      return json({ success: true, data: { entry, recovery: store.recovery } });
    }
    if (params.get("trash") === "1") {
      const store = await readTrashScheduleStore();
      const entries = store.entries.filter((entry) => entry.deletedAt !== null);
      return json({ success: true, data: { entries, count: entries.length, recovery: store.recovery } });
    }
    if (params.get("all") === "1") {
      const store = await readActiveScheduleStore();
      const entries = store.entries.filter((entry) => entry.deletedAt === null);
      return json({ success: true, data: { entries, count: entries.length, recovery: store.recovery } });
    }
    return json({ success: true, data: await schedulePayload(request) });
  } catch (error) {
    return storeError(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ success: false, error: "invalid JSON body" }, 400);
  }

  const timeZone = typeof (body as Record<string, unknown> | null)?.timeZone === "string"
    ? String((body as Record<string, unknown>).timeZone)
    : serverTimeZone();
  const entry = isScheduleEntry(body)
    ? body
    : isScheduleDraft(body)
      ? entryFromDraft(body, timeZone)
      : null;
  if (!entry) return json({ success: false, error: "invalid schedule entry" }, 400);
  if (entry.deletedAt !== null) return json({ success: false, error: "invalid schedule entry" }, 400);

  try {
    const result = await mutateActiveScheduleStore((entries) => {
      const existing = findByClientId(entries, entry.clientId);
      if (existing) {
        return { status: 200 as const, entry: existing, created: false };
      }
      const index = entries.findIndex((candidate) => candidate.id === entry.id);
      if (index >= 0) {
        entries[index] = entry;
      } else {
        entries.push(entry);
      }
      return { status: 201 as const, entry, created: true };
    });
    return json({ success: true, data: result.entry, created: result.created }, result.status);
  } catch (error) {
    return storeError(error);
  }
}

export async function PATCH(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ success: false, error: "invalid JSON body" }, 400);
  }
  const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const expectedUpdatedAt = typeof record.expectedUpdatedAt === "string" ? record.expectedUpdatedAt : "";
  if (!id) return json({ success: false, error: "missing id" }, 400);
  if (!expectedUpdatedAt) return json({ success: false, error: "missing expectedUpdatedAt" }, 400);
  const patch = validatePatch(record.patch);
  if (!patch) return json({ success: false, error: "invalid patch" }, 400);

  try {
    const result = patch.restore
      ? await restoreEntryFromTrash(id, expectedUpdatedAt)
      : await mutateActiveScheduleStore((entries) => {
        const entry = entries.find((candidate) => candidate.id === id && candidate.deletedAt === null);
        if (!entry) return { type: "not-found" as const };
        if (entry.updatedAt !== expectedUpdatedAt) return { type: "conflict" as const, entry };
        if (typeof patch.whatToDo === "string") entry.whatToDo = patch.whatToDo;
        if (typeof patch.enabled === "boolean") entry.enabled = patch.enabled;
        const completion = patch.completed;
        if (completion) {
          if (completion.value) {
            entry.completions[completion.date] = { at: new Date().toISOString(), by: "web" };
          } else {
            delete entry.completions[completion.date];
          }
        }
        entry.updatedAt = new Date().toISOString();
        return { type: "ok" as const, entry };
      });
    if (result.type === "not-found") return json({ success: false, error: "not found" }, 404);
    if (result.type === "conflict") {
      return json({ success: false, error: "conflict", data: result.entry }, 409);
    }
    return json({ success: true, data: result.entry });
  } catch (error) {
    return storeError(error);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  try {
    if (params.get("trash") === "1") {
      const removed = await emptyTrashStore();
      return json({ success: true, data: { removed } });
    }

    const id = params.get("id");
    const expectedUpdatedAt = params.get("expectedUpdatedAt") ?? "";
    if (!id) return json({ success: false, error: "missing id" }, 400);
    if (!expectedUpdatedAt) return json({ success: false, error: "missing expectedUpdatedAt" }, 400);

    if (params.get("permanent") === "1") {
      const result = await deleteEntryPermanentlyFromTrash(id, expectedUpdatedAt);
      if (result.type === "not-found") return json({ success: false, error: "not found" }, 404);
      if (result.type === "conflict") {
        return json({ success: false, error: "conflict", data: result.entry }, 409);
      }
      return json({ success: true, data: { removed: true, id } });
    }

    const result = await moveEntryToTrash(id, expectedUpdatedAt);
    if (result.type === "not-found") return json({ success: false, error: "not found" }, 404);
    if (result.type === "conflict") {
      return json({ success: false, error: "conflict", data: result.entry }, 409);
    }
    return json({ success: true, data: { removed: true, id } });
  } catch (error) {
    return storeError(error);
  }
}
