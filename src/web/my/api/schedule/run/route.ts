import { readActiveScheduleStore } from "../../../../../lib/stores/schedule-store";
import { readJsonBody } from "../../../../../lib/web/request";
import { aiTool } from "../../../../../scripts/index";

// One-click manual dispatch for a schedule entry. The schedulers command owns
// dispatch semantics (create/reuse session, send whatToDo, persist sessionId);
// this route only validates the target and forwards the command.
export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) return Response.json({ success: false, error: "missing id" }, { status: 400 });

  let store: Awaited<ReturnType<typeof readActiveScheduleStore>>;
  try {
    store = await readActiveScheduleStore();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ success: false, error: message }, { status: 500 });
  }

  // Manual dispatch persists the resolved session id, so a store that cannot
  // be written must not be dispatched from.
  if (store.recovery.writesPaused || store.recovery.state === "corrupt") {
    return Response.json(
      { success: false, error: "schedule store is read-only until recovery completes" },
      { status: 409 },
    );
  }

  const entry = store.entries.find((candidate) => candidate.id === id && candidate.deletedAt === null);
  if (!entry) return Response.json({ success: false, error: "not found" }, { status: 404 });

  let result: unknown;
  try {
    result = await aiTool.execute({ command: "schedulers", run: id });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ success: false, error: message }, { status: 500 });
  }

  const outcome = (result ?? {}) as {
    success?: boolean;
    message?: string;
    data?: { manualDispatch?: unknown };
  };
  if (outcome.success === false) {
    return Response.json(
      { success: false, error: outcome.message || "test dispatch failed" },
      { status: 500 },
    );
  }

  const manualDispatch = (outcome.data?.manualDispatch ?? null) as {
    status?: unknown;
    lastError?: unknown;
  } | null;
  if (manualDispatch?.status === "skipped") {
    return Response.json(
      { success: false, error: "schedule entry is no longer available" },
      { status: 409 },
    );
  }

  return Response.json({ success: true, data: manualDispatch });
}
