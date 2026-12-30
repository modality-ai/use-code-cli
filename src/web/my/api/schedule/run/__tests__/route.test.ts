import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../../../../lib/__tests__/named-cases";

const TRASHED_AT = "2026-12-03T00:00:00.000Z";

function activeEntry(id: string) {
  return { id, deletedAt: null as string | null };
}

let storeImpl: () => Promise<any>;
function resetStore() {
  storeImpl = async () => ({
    entries: [activeEntry("sched_1"), { id: "sched_trash", deletedAt: TRASHED_AT }],
    recovery: { state: "ok", writesPaused: false },
  });
}
resetStore();

const calls: any[] = [];
let aiToolImpl: (props: any) => Promise<any>;
function resetAiTool() {
  aiToolImpl = async (props: any) => {
    calls.push(props);
    return {
      success: true,
      data: { manualDispatch: { status: "dispatched", sessionId: "live-1", msgId: "msg-1" } },
    };
  };
}
resetAiTool();

const resetStoreModule = await bunMockModule("../../../../../../lib/stores/schedule-store", () => ({
  readActiveScheduleStore: () => storeImpl(),
}), import.meta.dir);

const resetScripts = await bunMockModule("../../../../../../scripts/index", () => ({
  aiTool: {
    execute: async (props: any) => aiToolImpl(props),
  },
}), import.meta.dir);

const { POST } = await import("../route");

afterAll(() => {
  resetScripts();
  resetStoreModule();
});

function postRun(body: unknown): Promise<Response> {
  return POST(new Request("http://localhost/my/api/schedule/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

describe("POST /my/api/schedule/run", () => {
  beforeEach(() => {
    calls.length = 0;
    resetStore();
    resetAiTool();
  });

  it("refuses a bad id, a missing or trashed entry and a read-only store, and runs nothing", async () => {
    const store = (recovery: object) => async () => ({ entries: [activeEntry("sched_1")], recovery });
    const rows: Record<string, [body: unknown, status: number, error: string, store?: () => Promise<unknown>]> = {
      "no id": [{}, 400, "missing id"],
      "empty id": [{ id: "" }, 400, "missing id"],
      "blank id": [{ id: "   " }, 400, "missing id"],
      "number id": [{ id: 42 }, 400, "missing id"],
      "unknown id": [{ id: "sched_missing" }, 404, "not found"],
      "trashed entry": [{ id: "sched_trash" }, 404, "not found"],
      "writes paused": [{ id: "sched_1" }, 409, "read-only", store({ state: "needs-recovery", writesPaused: true })],
      "corrupt store": [{ id: "sched_1" }, 409, "read-only", store({ state: "corrupt", writesPaused: false })],
    };
    for (const [name, [body, status, error, impl]] of Object.entries(rows)) await named(name, async () => {
      if (impl) storeImpl = impl;
      const res = await postRun(body);
      const json = await res.json();
      expect([res.status, json.success]).toEqual([status, false]);
      expect(json.error).toContain(error);
      expect(calls).toHaveLength(0);
    });
  });

  it("invokes the schedulers command with the entry id and returns manualDispatch", async () => {
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { status: "dispatched", sessionId: "live-1", msgId: "msg-1" },
    });
    expect(calls).toEqual([{ command: "schedulers", run: "sched_1" }]);
  });

  it("maps what the command answers: skipped 409, no data null, failed or thrown 500 with its message", async () => {
    const rows: Record<string, [answer: () => Promise<any>, status: number, body: unknown]> = {
      skipped: [async () => ({ success: true, data: { manualDispatch: { status: "skipped", reason: "manual" } } }), 409, { success: false, error: "schedule entry is no longer available" }],
      "no manualDispatch": [async () => ({ success: true, data: {} }), 200, { success: true, data: null }],
      failed: [async () => ({ success: false, message: "Manual dispatch failed" }), 500, { success: false, error: "Manual dispatch failed" }],
      thrown: [async () => { throw new Error("schedulers exploded"); }, 500, { success: false, error: "schedulers exploded" }],
    };
    for (const [name, [answer, status, body]] of Object.entries(rows)) await named(name, async () => {
      aiToolImpl = answer;
      const res = await postRun({ id: "sched_1" });
      expect([res.status, await res.json()]).toEqual([status, body]);
    });
  });
});
