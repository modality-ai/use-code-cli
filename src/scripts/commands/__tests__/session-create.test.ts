import { describe, expect, it } from "bun:test";
import { encodeProjectDir } from "../../../lib/sessions";
import { sessionCreateCommand } from "../session-create";
import type { SessionInfo } from "../../../lib/sessions";

describe("sessionCreate", () => {
  const cwd = process.cwd();
  const projDir = encodeProjectDir(cwd);
  const project = { dir: projDir, cwd, sessions: 0, updatedAt: 0 };
  const depsBase = {
    readProjects: async () => [project],
    readSessions: async () => [] as SessionInfo[],
  };

  it("missing name fails", async () => {
    const res = await sessionCreateCommand.create!({})({});
    expect(res.success).toBe(false);
    expect(res.message).toContain("--name");
  });

  it("invalid timeout fails", async () => {
    const res = await sessionCreateCommand.create!({})({ name: "demo", timeout: 0 });
    expect(res.success).toBe(false);
    expect(res.message).toContain("timeout");
  });

  it("existing reuse returns created:false", async () => {
    const s = { pid: 42, sessionId: "sid-1", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({ ...depsBase, readSessions: async () => [s] })({ name: "demo" });
    expect(res.success).toBe(true);
    expect(res.data.created).toBe(false);
    expect(res.data.resumed).toBe(false);
    expect(res.data.sessionId).toBe("sid-1");
    expect(res.message).toContain("Found existing session");
  });

  it("id-conflict error", async () => {
    const s = { pid: 1, sessionId: "other", name: "demo", cwd, online: false, status: "offline", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({ ...depsBase, readSessions: async () => [s] })({ name: "demo", id: "123e4567-e89b-42d3-a456-42661417400f" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("different session id");
  });

  it("successful create with generated id", async () => {
    const verifiedSession = { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({
        ...depsBase,
        uuid: () => "gen-id",
        spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
        waitForSpawnedSession: async () => ({ success: true, session: verifiedSession, logPath: "/tmp/log" }),
      })({ name: "demo" });
    expect(res.success).toBe(true);
    expect(res.data.created).toBe(true);
    expect(res.data.resumed).toBe(false);
    expect(res.data.sessionId).toBe("gen-id");
    expect(res.data.logPath).toBe("/tmp/log");
  });

  it("successful create with supplied id", async () => {
    const suppliedId = "123e4567-e89b-42d3-a456-426614174000";
    const verifiedSession = { pid: 7, sessionId: suppliedId, name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({
        ...depsBase,
        spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
        waitForSpawnedSession: async (input) => {
          expect(input.expectedId).toBe(suppliedId);
          expect(input.expectedName).toBe("demo");
          return { success: true, session: verifiedSession, logPath: "/tmp/log" };
        },
      })({ name: "demo", id: suppliedId });
    expect(res.success).toBe(true);
    expect(res.data.sessionId).toBe(suppliedId);
  });

  it("non-UUID supplied id fails", async () => {
    const res = await sessionCreateCommand.create!({ ...depsBase })({ name: "demo", id: "supplied-id" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("--id");
    expect(res.message).toContain("UUID");
    expect(res.data.statusCode).toBe(400);
  });

  it("existing offline session resumes with its own id and name", async () => {
    const sid = "123e4567-e89b-42d3-a456-426614174001";
    const offline = { pid: 42, sessionId: sid, name: "existing-name", cwd, online: false, status: "offline", updatedAt: 10 } as SessionInfo;
    const live = { ...offline, online: true, status: "idle" };
    let spawnInput: { id: string; name: string; resume?: boolean } | undefined;
    let verifyId: string | undefined;

    const res = await sessionCreateCommand.create!({
      ...depsBase,
      readSessions: async () => [offline],
      uuid: () => { throw new Error("uuid must not be called on resume"); },
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/resume.log" };
      },
      waitForSpawnedSession: async (input) => {
        verifyId = input.expectedId;
        expect(input.expectedName).toBe("existing-name");
        return { success: true, session: live as SessionInfo, logPath: "/tmp/resume.log" };
      },
    })({ name: "requested-name", id: sid });

    expect(res.success).toBe(true);
    expect(res.data.created).toBe(false);
    expect(res.data.resumed).toBe(true);
    expect(res.data.sessionId).toBe(sid);
    expect(res.message).toContain(`Resumed session ${sid} (existing-name)`);
    expect(spawnInput).toMatchObject({ id: sid, name: "existing-name", resume: true });
    expect(verifyId).toBe(sid);
  });

  it("created session carries the spawner's jobId into --json and the message", async () => {
    const verifiedSession = { pid: 6112, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async () => ({ success: true, logPath: "/tmp/log", jobId: "pty-1-6112", pid: 6112 }),
      waitForSpawnedSession: async () => ({ success: true, session: verifiedSession, logPath: "/tmp/log" }),
    })({ name: "demo" });

    expect(res.success).toBe(true);
    expect(res.data.jobId).toBe("pty-1-6112");
    // The human message keeps the session id and name, and adds the real job id.
    expect(res.message).toContain("gen-id");
    expect(res.message).toContain("demo");
    expect(res.message).toContain("pty job pty-1-6112 (pid 6112)");
  });

  it("resumed session carries the jobId too", async () => {
    const sid = "123e4567-e89b-42d3-a456-426614174002";
    const offline = { pid: 42, sessionId: sid, name: "existing-name", cwd, online: false, status: "offline", updatedAt: 10 } as SessionInfo;
    const live = { ...offline, pid: 7001, online: true, status: "idle" };
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      readSessions: async () => [offline],
      spawnSession: async () => ({ success: true, logPath: "/tmp/resume.log", jobId: "pty-2-7001", pid: 7001 }),
      waitForSpawnedSession: async () => ({ success: true, session: live as SessionInfo, logPath: "/tmp/resume.log" }),
    })({ name: "requested-name", id: sid });

    expect(res.success).toBe(true);
    expect(res.data.jobId).toBe("pty-2-7001");
    expect(res.message).toContain(`Resumed session ${sid} (existing-name)`);
    expect(res.message).toContain("pty job pty-2-7001 (pid 7001)");
  });

  it("omits jobId entirely when the spawner reported none", async () => {
    const verifiedSession = { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
      waitForSpawnedSession: async () => ({ success: true, session: verifiedSession, logPath: "/tmp/log" }),
    })({ name: "demo" });

    expect(res.success).toBe(true);
    expect(Object.hasOwn(res.data, "jobId")).toBe(false);
    expect(res.message).not.toContain("pty job");
    expect(res.message).toContain("Created session gen-id (demo)");
  });

  it("a failed verification still reports the job it left behind", async () => {
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async () => ({ success: true, logPath: "/tmp/log", jobId: "pty-3-9009", pid: 9009 }),
      waitForSpawnedSession: async () => ({ success: false, message: "Timed out", logPath: "/tmp/log" }),
    })({ name: "demo" });

    expect(res.success).toBe(false);
    expect(res.data.jobId).toBe("pty-3-9009");
    expect(res.data.logPath).toBe("/tmp/log");
  });

  it("verified live session is not resumed", async () => {
    const createdLive = { pid: 7, sessionId: "new-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const spawnInputs: Array<{ id: string; name: string; resume?: boolean }> = [];

    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "new-id",
      spawnSession: async (input) => {
        spawnInputs.push(input);
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({ success: true, session: createdLive, logPath: "/tmp/log" }),
    })({ name: "demo" });

    expect(res.success).toBe(true);
    expect(res.data.created).toBe(true);
    expect(res.data.resumed).toBe(false);
    expect(spawnInputs).toHaveLength(1);
    expect(spawnInputs[0]!.resume).toBeUndefined();
  });

  it("resume fails when session never becomes live", async () => {
    const offline = { pid: 42, sessionId: "sid-1", name: "demo", cwd, online: false, status: "offline", updatedAt: 10 } as SessionInfo;

    const res = await sessionCreateCommand.create!({
      ...depsBase,
      readSessions: async () => [offline],
      spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
      waitForSpawnedSession: async () => ({ success: true, session: offline, logPath: "/tmp/log" }),
    })({ name: "demo" });

    expect(res.success).toBe(false);
    expect(res.message).toContain("did not become live");
    expect(res.data.statusCode).toBe(500);
    expect(res.data.logPath).toBe("/tmp/log");
  });

  it("serializes same-name creates with different ids", async () => {
    const sessions: SessionInfo[] = [];
    let spawnCount = 0;
    const deps = {
      ...depsBase,
      readSessions: async () => {
        await Promise.resolve();
        return [...sessions];
      },
      uuid: () => "unused-id",
      spawnSession: async (input: { id: string; name: string }) => {
        await Promise.resolve();
        spawnCount += 1;
        sessions.push({
          pid: 7,
          sessionId: input.id,
          name: input.name,
          cwd,
          online: true,
          status: "idle",
          updatedAt: 10,
        } as SessionInfo);
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async (input: { expectedId: string }) => ({
        success: true,
        session: sessions.find((s) => s.sessionId === input.expectedId)!,
        logPath: "/tmp/log",
      }),
    };

    const [left, right] = await Promise.all([
      sessionCreateCommand.create!(deps)({ name: "concurrent-demo", id: "123e4567-e89b-42d3-a456-42661417400a" }),
      sessionCreateCommand.create!(deps)({ name: "concurrent-demo", id: "123e4567-e89b-42d3-a456-42661417400b" }),
    ]);
    const results = [left, right];
    const created = results.filter((r) => r.success && r.data.created === true);
    const conflicted = results.filter((r) => r.data.statusCode === 409);

    expect(created).toHaveLength(1);
    expect(conflicted).toHaveLength(1);
    expect(spawnCount).toBe(1);
  });

  it("missing claude failure", async () => {
    const res = await sessionCreateCommand.create!({
        ...depsBase,
        spawnSession: async () => ({ success: false, message: "claude binary not found on PATH" }),
      })({ name: "demo" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("claude");
  });

  it("timeout failure", async () => {
    const res = await sessionCreateCommand.create!({
        ...depsBase,
        spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
        waitForSpawnedSession: async () => ({ success: false, message: "Timed out", logPath: "/tmp/log" }),
      })({ name: "demo" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("Timed out");
    expect(res.data.logPath).toBe("/tmp/log");
  });

  it("log read failure tolerated", async () => {
    const verifiedSession = { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo;
    const res = await sessionCreateCommand.create!({
        ...depsBase,
        uuid: () => "gen-id",
        spawnSession: async () => ({ success: true, logPath: "/tmp/log" }),
        waitForSpawnedSession: async () => ({ success: true, session: verifiedSession, logPath: "/tmp/log" }),
      })({ name: "demo" });
    expect(res.success).toBe(true);
    expect(res.data.created).toBe(true);
  });
});
