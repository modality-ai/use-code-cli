import { describe, expect, it } from "bun:test";
import { reopenSession, type ReopenDeps } from "../route";
import { named } from "../../../../../../lib/__tests__/named-cases";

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

  it("rejects a bad id, a missing or unknown project and a bin with arguments, and creates nothing", async () => {
    const rows: Record<string, [body: unknown, status: number, error: string]> = {
      "bad id": [{ name: "alpha", id: "not-a-uuid", project: PROJECT }, 400, "id"],
      "no project": [{ name: "alpha", id: ID }, 400, "project"],
      "unknown project": [{ name: "alpha", id: ID, project: "/nope" }, 404, `No project matches "/nope"`],
      "bin with arguments": [{ project: PROJECT, agentBin: "/opt/bin/claude --model opus" }, 400, "binary alone"],
    };
    for (const [name, [body, status, error]] of Object.entries(rows)) await named(name, async () => {
      const d = deps();
      const res = await reopenSession(post(body), d);
      expect(res.status).toBe(status);
      expect((await res.json()).error).toContain(error);
      expect(d.calls).toEqual([]);
    });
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

  it("passes agentBin and trimmed args through; blank args are left out", async () => {
    const rows: Record<string, [given: object, passed: object]> = {
      "bin and args": [{ agentBin: "/opt/bin/claude", args: "James --model opus" }, { agentBin: "/opt/bin/claude", args: "James --model opus" }],
      "args with spaces around": [{ args: "  James  " }, { args: "James" }],
      "blank args": [{ args: "   " }, {}],
      "quoted bin path with spaces": [{ agentBin: "'/w/my tools/claude'" }, { agentBin: "'/w/my tools/claude'" }],
    };
    for (const [name, [given, passed]] of Object.entries(rows)) await named(name, async () => {
      const d = deps();
      expect((await reopenSession(post({ project: PROJECT, ...given }), d)).status).toBe(200);
      expect(d.calls).toEqual([{ command: "session-create", project: PROJECT, json: true, ...passed }]);
    });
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

  it("the status is the returned session's, and left out when it cannot be resolved", async () => {
    await named("looks the status up by the returned sessionId, not by project", async () => {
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
    await named("omits status when the session cannot be resolved after create", async () => {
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

  it("a CLI failure keeps its status and message; a throw is 500", async () => {
    await named("passes through a CLI failure with its status", async () => {
      const d = deps({
        execute: async () => ({ success: false, message: "Session id not found", data: { statusCode: 409 } }),
      });
      const res = await reopenSession(post({ name: "alpha", id: ID, project: PROJECT }), d);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ success: false, error: "Session id not found" });
    });
    await named("returns 500 when the CLI throws", async () => {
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
});
