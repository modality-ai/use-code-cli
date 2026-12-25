import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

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

  it("returns 400 when id is missing or blank", async () => {
    for (const body of [{}, { id: "" }, { id: "   " }, { id: 42 }]) {
      const res = await postRun(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ success: false, error: "missing id" });
    }
    expect(calls).toHaveLength(0);
  });

  it("returns 404 for an unknown id", async () => {
    const res = await postRun({ id: "sched_missing" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not found");
    expect(calls).toHaveLength(0);
  });

  it("returns 404 for a trashed entry", async () => {
    const res = await postRun({ id: "sched_trash" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not found");
    expect(calls).toHaveLength(0);
  });

  it("returns 409 when the store has paused writes", async () => {
    storeImpl = async () => ({
      entries: [activeEntry("sched_1")],
      recovery: { state: "needs-recovery", writesPaused: true },
    });
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("read-only");
    expect(calls).toHaveLength(0);
  });

  it("returns 409 when the store is corrupt", async () => {
    storeImpl = async () => ({
      entries: [activeEntry("sched_1")],
      recovery: { state: "corrupt", writesPaused: false },
    });
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(409);
    expect(calls).toHaveLength(0);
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

  it("returns 409 when the dispatch is skipped", async () => {
    aiToolImpl = async (props: any) => {
      calls.push(props);
      return {
        success: true,
        data: { manualDispatch: { status: "skipped", reason: "manual" } },
      };
    };
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      success: false,
      error: "schedule entry is no longer available",
    });
  });

  it("returns data null when the command omits manualDispatch", async () => {
    aiToolImpl = async (props: any) => {
      calls.push(props);
      return { success: true, data: {} };
    };
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: null });
  });

  it("returns 500 with the command message when the command fails", async () => {
    aiToolImpl = async (props: any) => {
      calls.push(props);
      return { success: false, message: "Manual dispatch failed" };
    };
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Manual dispatch failed" });
  });

  it("returns 500 when the command throws", async () => {
    aiToolImpl = async () => {
      throw new Error("schedulers exploded");
    };
    const res = await postRun({ id: "sched_1" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "schedulers exploded" });
  });
});
