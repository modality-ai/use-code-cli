import { buildScheduleData } from "../../../../lib/schedule";
import {
  entryFromLegacyAdd,
  findByClientId,
  isScheduleEntry,
  isScheduleSaved,
  mutateScheduleStore,
  readScheduleStore,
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

function readDate(request: Request): Date {
  const value = new URL(request.url).searchParams.get("date");
  if (!value) return new Date();
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function schedulePayload(request: Request) {
  const store = readScheduleStore();
  return {
    ...buildScheduleData(store.entries, readDate(request)),
    recovery: store.recovery,
  };
}

interface SchedulePatch {
  title?: string;
  enabled?: boolean;
  completed?: { date: string; value: boolean };
}

function validatePatch(patch: unknown): SchedulePatch | null {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const record = patch as Record<string, unknown>;
  const out: SchedulePatch = {};
  if ("title" in record) {
    if (typeof record.title !== "string" || record.title.trim() === "") return null;
    out.title = record.title.trim();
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
  return Object.keys(out).length > 0 ? out : null;
}

// Domain 1 only. Transcript loops/monitors are served by /my/api/loops and
// /my/api/monitors so no single response merges the three domains.
export async function GET(request: Request): Promise<Response> {
  try {
    return json({ success: true, data: schedulePayload(request) });
  } catch (error) {
    return err(error);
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
    : isScheduleSaved(body)
      ? entryFromLegacyAdd(body, timeZone)
      : null;
  if (!entry) return json({ success: false, error: "invalid schedule entry" }, 400);

  try {
    const result = await mutateScheduleStore((entries) => {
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
    if (error instanceof ScheduleStoreCorruptError) return err(error, 503);
    return err(error);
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
    const result = await mutateScheduleStore((entries) => {
      const entry = entries.find((candidate) => candidate.id === id && candidate.deletedAt === null);
      if (!entry) return { type: "not-found" as const };
      if (entry.updatedAt !== expectedUpdatedAt) return { type: "conflict" as const, entry };
      if (typeof patch.title === "string") entry.title = patch.title;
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
    if (error instanceof ScheduleStoreCorruptError) return err(error, 503);
    return err(error);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const expectedUpdatedAt = url.searchParams.get("expectedUpdatedAt") ?? "";
  if (!id) return json({ success: false, error: "missing id" }, 400);
  if (!expectedUpdatedAt) return json({ success: false, error: "missing expectedUpdatedAt" }, 400);

  try {
    const result = await mutateScheduleStore((entries) => {
      const entry = entries.find((candidate) => candidate.id === id && candidate.deletedAt === null);
      if (!entry) return { type: "not-found" as const };
      if (entry.updatedAt !== expectedUpdatedAt) return { type: "conflict" as const, entry };
      entry.deletedAt = new Date().toISOString();
      entry.updatedAt = entry.deletedAt;
      return { type: "ok" as const, entry };
    });
    if (result.type === "not-found") return json({ success: false, error: "not found" }, 404);
    if (result.type === "conflict") {
      return json({ success: false, error: "conflict", data: result.entry }, 409);
    }
    return json({ success: true, data: { removed: true, id } });
  } catch (error) {
    if (error instanceof ScheduleStoreCorruptError) return err(error, 503);
    return err(error);
  }
}
