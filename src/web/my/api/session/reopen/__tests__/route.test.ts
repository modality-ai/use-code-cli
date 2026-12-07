import { describe, expect, it } from "bun:test";
import { reopenSession, type ReopenDeps } from "../route";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const PROJECT = "/repo/use-code-cli";

const post = (body: unknown) =>
  new Request("http://localhost/my/api/session/reopen", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function deps(over: Partial<ReopenDeps> = {}): ReopenDeps & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    readSessions: (async () => [
      { sessionId: ID, name: "alpha", cwd: PROJECT, online: true, status: "busy" },
    ]) as unknown as ReopenDeps["readSessions"],
    findSessionsFuzzy: ((all: any[], q: string) =>
      all.filter((s) => s.cwd === q || s.sessionId === q || s.name === q)) as unknown as ReopenDeps["findSessionsFuzzy"],
    pickBestSession: ((m: any[]) => m[0]) as unknown as ReopenDeps["pickBestSession"],
    execute: async (args) => {
      calls.push(args);
      return { success: true, data: { sessionId: ID, name: "alpha", pid: 42 } };
    },
    ...over,
  };
}

describe("POST /my/api/session/reopen", () => {
  it("reopens with project, name and id", async () => {
    const d = deps();
    const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
    expect(res.status).toBe(200);
    // The status is the resolved session's, never an optimistic "idle".
    expect(await res.json()).toEqual({
      success: true,
      sessionId: ID,
      name: "alpha",
      pid: 42,
      status: "busy",
      online: true,
    });
    expect(d.calls).toEqual([
      { command: "session-create", project: PROJECT, name: "alpha", id: ID, json: true },
    ]);
  });

  it("rejects a missing or invalid id", async () => {
    for (const [id, status] of [["", 400], ["not-a-uuid", 400]] as const) {
      const res = await reopenSession(post({ name: "alpha", id, project: PROJECT }), deps());
      expect(res.status).toBe(status);
      expect((await res.json()).error).toContain("id");
    }
  });

  it("requires name and project", async () => {
    expect((await reopenSession(post({ id: ID, project: PROJECT }), deps())).status).toBe(400);
    expect((await reopenSession(post({ name: "alpha", id: ID }), deps())).status).toBe(400);
  });

  it("returns 404 when the project has no session", async () => {
    const d = deps({
      readSessions: (async () => []) as unknown as ReopenDeps["readSessions"],
    });
    const res = await reopenSession(post({ name: "alpha", id: ID, project: "/nope" }), d);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("project not found");
    expect(d.calls).toEqual([]);
  });

  it("omits status when the session cannot be resolved after create", async () => {
    let created = false;
    const d = deps({
      // Found before the create, gone afterwards.
      readSessions: (async () =>
        created ? [] : [{ sessionId: ID, name: "alpha", cwd: PROJECT, online: true, status: "waiting" }]) as unknown as ReopenDeps["readSessions"],
      execute: async () => {
        created = true;
        return { success: true, data: { sessionId: ID, name: "alpha", pid: 42 } };
      },
    });
    const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect("status" in body).toBe(false);
    expect("online" in body).toBe(false);
  });

  it("reports the real waiting status, not idle", async () => {
    const d = deps({
      readSessions: (async () => [
        { sessionId: ID, name: "alpha", cwd: PROJECT, online: true, status: "waiting" },
      ]) as unknown as ReopenDeps["readSessions"],
    });
    const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
    const body = await res.json();
    expect(body.status).toBe("waiting");
    expect(body.online).toBe(true);
  });

  it("passes through a CLI failure with its status", async () => {
    const d = deps({
      execute: async () => ({ success: false, message: "Session id not found", data: { statusCode: 409 } as any }),
    });
    const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: "Session id not found" });
  });

  it("returns 500 when the CLI throws", async () => {
    const d = deps({
      execute: async () => {
        throw new Error("boom");
      },
    });
    const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("boom");
  });
});
