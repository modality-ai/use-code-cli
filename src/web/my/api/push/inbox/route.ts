import {
  emptyNotificationTrash,
  getInboxCounts,
  listInbox,
  markRead,
  markUnread,
  restoreFromTrash,
  softDelete,
  type PushInboxStatus,
  type PushInboxTarget,
} from "../../../../../lib/push-inbox";

function jsonError(error: string, status = 400): Response {
  return Response.json({ success: false, error }, { status });
}

/** Validation failures stay verbatim (400); storage failures are reported
 * generically so internal paths and filesystem errors never reach clients. */
function errorResponse(err: unknown, treatIdsRequired = false): Response {
  const message = err instanceof Error ? err.message : String(err);
  const validation = message.startsWith("invalid ") || (treatIdsRequired && message === "ids required");
  return Response.json(
    { success: false, error: validation ? message : "inbox store unavailable" },
    { status: validation ? 400 : 500 },
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new Error("invalid JSON body");
  }
}

function parseStatus(value: string | null): PushInboxStatus {
  if (value === null || value === "" || value === "active") return "active";
  if (value === "trash" || value === "all") return value;
  throw new Error("invalid status");
}

function parseLimit(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d+$/.test(value)) throw new Error("invalid limit");
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("invalid limit");
  return limit;
}

function parseIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("ids required");
  const ids = value.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) throw new Error("ids required");
  return ids;
}

function parseTarget(body: Record<string, unknown>): PushInboxTarget {
  if (body.all === true || body.ids === "all") return { all: true };
  return parseIds(body.ids);
}

function parseActionTarget(body: Record<string, unknown>): string[] {
  if (body.all === true || body.ids === "all") {
    throw new Error("ids required");
  }
  return parseIds(body.ids);
}

export async function GET(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const status = parseStatus(url.searchParams.get("status"));
    const limit = parseLimit(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor");
    const data = await listInbox({ status, limit, cursor: cursor || undefined });
    return Response.json({ success: true, data });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = asRecord(await readJsonBody(request));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(message, 400);
  }

  const action = body.action;
  if (typeof action !== "string" || action.length === 0) {
    return jsonError("action required", 400);
  }

  try {
    let updated = 0;
    switch (action) {
      case "read":
        updated = await markRead(parseTarget(body));
        break;
      case "unread":
        updated = await markUnread(parseActionTarget(body));
        break;
      case "delete":
        updated = await softDelete(parseTarget(body));
        break;
      case "restore":
        updated = await restoreFromTrash(parseActionTarget(body));
        break;
      default:
        return jsonError("invalid action", 400);
    }
    const counts = await getInboxCounts();
    return Response.json({ success: true, data: { action, updated, ...counts } });
  } catch (err) {
    return errorResponse(err, true);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("trash") !== "1") {
      return jsonError("trash=1 required", 400);
    }
    const removed = await emptyNotificationTrash();
    const counts = await getInboxCounts();
    return Response.json({ success: true, data: { removed, ...counts } });
  } catch (err) {
    return errorResponse(err);
  }
}
