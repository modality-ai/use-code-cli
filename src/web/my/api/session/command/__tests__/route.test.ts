import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../../../../lib/__tests__/named-cases";

const fixtureSessions = [
  { pid: 30078, sessionId: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda", name: "alpha", online: true, cwd: "/tmp/a", status: "idle", updatedAt: 10 },
  { pid: 38240, sessionId: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda", name: "beta", online: true, cwd: "/tmp/b", status: "idle", updatedAt: 20 },
  { pid: 40000, sessionId: "offline-session", name: "gamma", online: false, cwd: "/tmp/c", status: "idle", updatedAt: 5 },
];

const calls: any[] = [];
let readSessionsImpl = async (_includeOffline?: boolean) => fixtureSessions;
let aiToolImpl: (props: any) => Promise<any>;

function resetAiTool() {
  aiToolImpl = async (props: any) => {
    calls.push(props);
    return { success: true, message: "beta\n  state  idle · active", data: { pid: 38240 } };
  };
}
resetAiTool();

const resetSessions = await bunMockModule("../../../../../../lib/sessions", () => ({
  readSessions: (includeOffline?: boolean) => readSessionsImpl(includeOffline),
  findOfflineTranscriptPath: async () => null,
  findSessionsFuzzy: (sessions: any[], target: string) => {
    const exact = sessions.filter((s) => s.name === target || s.sessionId === target);
    if (exact.length > 0) return exact;
    return sessions.filter((s) => (s.name ?? "").startsWith(target));
  },
}), import.meta.dir);

const resetScripts = await bunMockModule("../../../../../../scripts/index", () => ({
  aiTool: {
    execute: async (props: any) => aiToolImpl(props),
  },
}), import.meta.dir);

const { POST } = await import("../route");

afterAll(() => {
  resetScripts();
  resetSessions();
});

function post(body: unknown): Promise<Response> {
  return POST(new Request("http://localhost/my/api/session/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

describe("POST /my/api/session/command", () => {
  const reset = () => {
    calls.length = 0;
    readSessionsImpl = async () => fixtureSessions;
    resetAiTool();
  };
  beforeEach(reset);

  it("runs session-info in-process and returns the CLI's text", async () => {
    const res = await post({ id: "session-info", target: "beta" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.message).toBe("beta\n  state  idle · active");
    expect(typeof body.ms).toBe("number");
    expect(calls).toEqual([{ command: "session", target: "38240", json: true }]);
  });

  it("refuses an unknown id, a bad body and an unknown session, and never executes", async () => {
    await named("returns 400 for an unknown id and never executes", async () => {
      for (const id of ["session-stop", "toString", "__proto__", "", 42]) {
        const res = await post({ id, target: "beta" });
        expect(res.status).toBe(400);
        expect((await res.json()).success).toBe(false);
      }
      expect(calls).toEqual([]);
    });
    reset();
    await named("returns 400 for a bad body", async () => {
      for (const body of ["not json", {}, { id: "session-info" }, { id: "session-info", target: "  " }, { id: "session-info", target: 7 }]) {
        const res = await post(body);
        expect(res.status).toBe(400);
      }
      expect(calls).toEqual([]);
    });
    reset();
    await named("returns 404 when no session matches the target", async () => {
      readSessionsImpl = async () => [];
      const res = await post({ id: "session-info", target: "zzz" });
      expect(res.status).toBe(404);
      expect((await res.json()).success).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  it("ignores extra body keys: execute gets exactly the predefined args", async () => {
    const res = await post({ id: "session-info", target: "beta", command: "session", stop: true, flags: ["--delete-all"], json: false });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ command: "session", target: "38240", json: true }]);
  });

  it("targets the live pid when sessionIds collide, the sessionId when offline", async () => {
    await named("targets the live pid when sessionIds collide", async () => {
      await post({ id: "session-info", target: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda" });
      expect(calls[0].target).toBe("38240");
    });
    reset();
    await named("targets the sessionId of an offline session", async () => {
      const res = await post({ id: "session-info", target: "gamma" });
      expect(res.status).toBe(200);
      expect(calls[0].target).toBe("offline-session");
    });
  });

  it("a thrown error or success:false keeps its status and reason", async () => {
    await named("maps a thrown error to success:false with its status", async () => {
      aiToolImpl = async () => { throw new Error("boom"); };
      let res = await post({ id: "session-info", target: "beta" });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ success: false, error: "boom" });

      aiToolImpl = async () => { throw new Error("session not found"); };
      res = await post({ id: "session-info", target: "beta" });
      expect(res.status).toBe(404);
    });
    reset();
    await named("maps success:false from the CLI to its status", async () => {
      aiToolImpl = async () => ({ success: false, message: `No session matches "38240". Try: use-code-cli sessions --all` });
      const res = await post({ id: "session-info", target: "beta" });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toContain("No session matches");
    });
  });
});
