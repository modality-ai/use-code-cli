import { describe, expect, it } from "bun:test";
import { reopenSession, type ReopenDeps } from "../route";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const NEW_ID = "123e4567-e89b-42d3-a456-426614174099";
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
    // The project list knows the project even when it has no sessions yet.
    resolveProject: (async (target?: string) =>
      target === PROJECT || target === "/repo/fresh"
        ? { ok: true, proj: { dir: "-repo-use-code-cli", cwd: String(target), sessions: 0, updatedAt: 0 } }
        : { ok: false, message: `No project matches "${target}"` }) as unknown as ReopenDeps["resolveProject"],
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

  it("rejects an invalid id but accepts a missing one", async () => {
    const res = await reopenSession(post({ name: "alpha", id: "not-a-uuid", project: PROJECT }), deps());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("id");

    const ok = await reopenSession(post({ project: PROJECT }), deps());
    expect(ok.status).toBe(200);
  });

  it("requires project only", async () => {
    expect((await reopenSession(post({ name: "alpha", id: ID }), deps())).status).toBe(400);
    expect((await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), deps())).status).toBe(200);
  });

  it("creates without an id or name: session-create mints both", async () => {
    const d = deps({
      execute: async (args) => {
        d.calls.push(args);
        return { success: true, data: { sessionId: NEW_ID, name: "use-code-cli-1219-2152", pid: 7 } };
      },
    });
    const res = await reopenSession(post({ project: PROJECT }), d);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sessionId).toBe(NEW_ID);
    expect(body.name).toBe("use-code-cli-1219-2152");
    expect(d.calls).toEqual([{ command: "session-create", project: PROJECT, json: true }]);
  });

  it("passes agentBin and args through when given", async () => {
    const d = deps();
    await reopenSession(post({ project: PROJECT, agentBin: "/opt/bin/claude", args: "James --model opus" }), d);
    expect(d.calls[0]).toMatchObject({ agentBin: "/opt/bin/claude", args: "James --model opus" });
  });

  it("trims args and omits blank ones", async () => {
    const d = deps();
    await reopenSession(post({ project: PROJECT, args: "  James  " }), d);
    await reopenSession(post({ project: PROJECT, args: "   " }), d);
    expect(d.calls[0]).toMatchObject({ args: "James" });
    expect(Object.hasOwn(d.calls[1] as object, "args")).toBe(false);
  });

  it("rejects an agentBin carrying extra arguments with a 400", async () => {
    const d = deps();
    const res = await reopenSession(post({ project: PROJECT, agentBin: "/opt/bin/claude --model opus" }), d);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("binary alone");
    expect(d.calls).toEqual([]);
  });

  it("accepts a quoted agentBin path with spaces", async () => {
    const d = deps();
    const res = await reopenSession(post({ project: PROJECT, agentBin: "'/w/my tools/claude'" }), d);
    expect(res.status).toBe(200);
    expect(d.calls[0]).toMatchObject({ agentBin: "'/w/my tools/claude'" });
  });

  it("returns 404 only for an unknown project", async () => {
    const d = deps();
    const res = await reopenSession(post({ name: "alpha", id: ID, project: "/nope" }), d);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe(`No project matches "/nope"`);
    expect(d.calls).toEqual([]);
  });

  it("accepts a known project that has zero sessions", async () => {
    const d = deps({
      readSessions: (async () => []) as unknown as ReopenDeps["readSessions"],
      execute: async (args) => {
        d.calls.push(args);
        return { success: true, data: { sessionId: NEW_ID, name: "first" } };
      },
    });
    const res = await reopenSession(post({ project: "/repo/fresh" }), d);
    expect(res.status).toBe(200);
    expect((await res.json()).sessionId).toBe(NEW_ID);
  });

  it("looks the status up by the returned sessionId, not by project", async () => {
    const d = deps({
      readSessions: (async () => [
        { sessionId: "other", name: "other", cwd: PROJECT, online: true, status: "busy" },
        { sessionId: NEW_ID, name: "fresh", cwd: PROJECT, online: true, status: "waiting" },
      ]) as unknown as ReopenDeps["readSessions"],
      execute: async () => ({ success: true, data: { sessionId: NEW_ID, name: "fresh" } }),
    });
    const body = await (await reopenSession(post({ project: PROJECT }), d)).json();
    expect(body.status).toBe("waiting");
    expect(body.online).toBe(true);
  });

  it("omits status when the session cannot be resolved after create", async () => {
    const d = deps({
      readSessions: (async () => []) as unknown as ReopenDeps["readSessions"],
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

  it("returns 200 with online:false when the session was created but never came online", async () => {
    const d = deps({
      execute: async () => ({
        success: false,
        message: `Created session ${NEW_ID} did not become live`,
        data: { statusCode: 500, online: false, sessionId: NEW_ID, name: "fresh" },
      }),
    });
    const res = await reopenSession(post({ project: PROJECT }), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, sessionId: NEW_ID, name: "fresh", online: false });
  });

  it("passes through a CLI failure with its status", async () => {
    const d = deps({
      execute: async () => ({ success: false, message: "Session id not found", data: { statusCode: 409 } }),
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
