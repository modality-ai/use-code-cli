import { describe, expect, it } from "bun:test";
import { encodeProjectDir } from "../../../lib/sessions";
import { defaultSessionName } from "../../../lib/session-create";
import { sessionCreateCommand } from "../session-create";
import type { SessionInfo } from "../../../lib/sessions";

describe("defaultSessionName", () => {
  // Tests run in UTC; the clock is always a parameter.
  const now = new Date("2026-12-19T21:52:00Z");

  it("is <project basename>-<MMDD-HHmm>", () => {
    expect(defaultSessionName("/Volumes/GoldenSnake/git/use-code-cli", now)).toBe("use-code-cli-1219-2152");
    expect(defaultSessionName("/repo/with-trailing/", now)).toBe("with-trailing-1219-2152");
  });

  it("appends -2, -3… while the name is taken", () => {
    expect(defaultSessionName("/repo/app", now, ["app-1219-2152"])).toBe("app-1219-2152-2");
    expect(defaultSessionName("/repo/app", now, ["app-1219-2152", "app-1219-2152-2"])).toBe("app-1219-2152-3");
    expect(defaultSessionName("/repo/app", now, ["other-1219-2152"])).toBe("app-1219-2152");
  });
});

describe("sessionCreate", () => {
  const cwd = process.cwd();
  const projDir = encodeProjectDir(cwd);
  const project = { dir: projDir, cwd, sessions: 0, updatedAt: 0 };
  const depsBase = {
    readProjects: async () => [project],
    readSessions: async () => [] as SessionInfo[],
  };

  it("blank name gets the default <base>-<MMDD-HHmm>", async () => {
    let spawnInput: { name: string } | undefined;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      now: () => new Date("2026-12-19T21:52:00Z"),
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async (input) => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: input.expectedName, cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({});
    expect(res.success).toBe(true);
    const expected = defaultSessionName(cwd, new Date("2026-12-19T21:52:00Z"));
    expect(spawnInput!.name).toBe(expected);
  });

  it("a blank name that collides gets -2", async () => {
    const taken = defaultSessionName(cwd, new Date("2026-12-19T21:52:00Z"));
    const existing = { pid: 1, sessionId: "old", name: taken, cwd, online: false, status: "offline", updatedAt: 1 } as SessionInfo;
    let spawnInput: { name: string } | undefined;
    await sessionCreateCommand.create!({
      ...depsBase,
      readSessions: async () => [existing],
      now: () => new Date("2026-12-19T21:52:00Z"),
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async (input) => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: input.expectedName, cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({});
    expect(spawnInput!.name).toBe(`${taken}-2`);
  });

  it("passes agentBin to spawnSession", async () => {
    let spawnInput: { agentBin?: string } | undefined;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({ name: "demo", agentBin: " /opt/bin/claude " });
    expect(res.success).toBe(true);
    expect(spawnInput!.agentBin).toBe("/opt/bin/claude");
  });

  it("treats a blank agentBin as not given", async () => {
    let spawnInput: Record<string, unknown> | undefined;
    await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input as unknown as Record<string, unknown>;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({ name: "demo", agentBin: "   " });
    expect(spawnInput && Object.hasOwn(spawnInput, "agentBin")).toBe(false);
  });

  it("rejects an agentBin that carries extra arguments", async () => {
    let spawned = false;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      spawnSession: async () => {
        spawned = true;
        return { success: true, logPath: "/tmp/log" };
      },
    })({ name: "demo", agentBin: "claude --model opus" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("--args");
    expect(res.data.statusCode).toBe(400);
    expect(spawned).toBe(false);
  });

  it("accepts a quoted agentBin path with spaces", async () => {
    let spawnInput: { agentBin?: string } | undefined;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({ name: "demo", agentBin: "'/w/my tools/claude'" });
    expect(res.success).toBe(true);
    expect(spawnInput!.agentBin).toBe("'/w/my tools/claude'");
  });

  it("passes trimmed args to spawnSession", async () => {
    let spawnInput: { args?: string } | undefined;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({ name: "demo", args: "  James --model opus  " });
    expect(res.success).toBe(true);
    expect(spawnInput!.args).toBe("James --model opus");
  });

  it("omits blank args", async () => {
    let spawnInput: Record<string, unknown> | undefined;
    await sessionCreateCommand.create!({
      ...depsBase,
      uuid: () => "gen-id",
      spawnSession: async (input) => {
        spawnInput = input as unknown as Record<string, unknown>;
        return { success: true, logPath: "/tmp/log" };
      },
      waitForSpawnedSession: async () => ({
        success: true,
        session: { pid: 7, sessionId: "gen-id", name: "demo", cwd, online: true, status: "idle", updatedAt: 10 } as SessionInfo,
        logPath: "/tmp/log",
      }),
    })({ name: "demo", args: "   " });
    expect(spawnInput && Object.hasOwn(spawnInput, "args")).toBe(false);
  });

  it("agentHelp runs --help in a PTY and creates no session", async () => {
    const seen: string[] = [];
    let spawned = false;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      spawnSession: async () => {
        spawned = true;
        return { success: true, logPath: "/tmp/log" };
      },
      runAgentHelp: async (input) => {
        seen.push(input.bin);
        return { code: 0, output: "Usage: claude [options] [prompt]", timedOut: false };
      },
    })({ agentBin: "/opt/bin/claude", agentHelp: true });
    expect(res.success).toBe(true);
    expect(res.message).toContain("Usage: claude");
    expect(seen).toEqual(["/opt/bin/claude"]);
    expect(spawned).toBe(false);
  });

  it("agentHelp rejects a bin carrying extra arguments", async () => {
    let ran = false;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      runAgentHelp: async () => {
        ran = true;
        return { code: 0, output: "", timedOut: false };
      },
    })({ agentBin: "claude --model opus", agentHelp: true });
    expect(res.success).toBe(false);
    expect(res.message).toContain("--args");
    expect(ran).toBe(false);
  });

  it("agentHelp reports a timeout as a 504", async () => {
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      runAgentHelp: async () => ({ code: null, output: "partial", timedOut: true }),
    })({ agentBin: "/opt/bin/claude", agentHelp: true });
    expect(res.success).toBe(false);
    expect(res.data.statusCode).toBe(504);
  });

  it("agentHelp fails when the shell cannot find the bin", async () => {
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      runAgentHelp: async () => ({ code: 127, output: "bash: nope: command not found", timedOut: false }),
    })({ agentBin: "nope", agentHelp: true });
    expect(res.success).toBe(false);
    expect(res.message).toContain("not found");
  });

  it("agentHelp looks the project up like a create does (positional target included)", async () => {
    const targets: (string | undefined)[] = [];
    await sessionCreateCommand.create!({
      ...depsBase,
      resolveProject: (async (target?: string) => {
        targets.push(target);
        return { ok: false, message: "No project matches" };
      }) as never,
      runAgentHelp: async () => ({ code: 0, output: "", timedOut: false }),
    })({ target: "my-project", agentHelp: true });
    expect(targets).toEqual(["my-project"]);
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

  it("a name that is an existing session's id resumes that session under its own name", async () => {
    const sid = "123e4567-e89b-42d3-a456-426614174001";
    const offline = { pid: 0, sessionId: sid, name: "existing-name", cwd, online: false, status: "offline", updatedAt: 10 } as SessionInfo;
    let spawnInput: { id: string; name: string; resume?: boolean } | undefined;
    const res = await sessionCreateCommand.create!({
      ...depsBase,
      readSessions: async () => [offline],
      spawnSession: async (input) => { spawnInput = input; return { success: true }; },
      waitForSpawnedSession: async () => ({ success: true, session: { ...offline, online: true } }),
    })({ name: sid.toUpperCase() });

    expect(res.data).toMatchObject({ resumed: true, sessionId: sid, name: "existing-name" });
    expect(spawnInput).toMatchObject({ id: sid, name: "existing-name", resume: true });
  });

  it("a name shaped like an id with no session in this project (unknown, or another project's) is a plain name", async () => {
    const sid = "123e4567-e89b-42d3-a456-426614174001";
    const elsewhere = { pid: 0, sessionId: sid, name: "other", cwd: "/some/other/project", online: false, status: "offline", updatedAt: 10 } as SessionInfo;
    for (const sessions of [[], [elsewhere]]) {
      let spawnInput: { id: string; name: string; resume?: boolean } | undefined;
      const res = await sessionCreateCommand.create!({
        ...depsBase,
        readSessions: async () => sessions,
        uuid: () => "new-id",
        spawnSession: async (input) => { spawnInput = input; return { success: true }; },
        waitForSpawnedSession: async () => ({ success: true, session: { pid: 1, sessionId: "new-id", name: sid, cwd, online: true, status: "idle" } as SessionInfo }),
      })({ name: sid });

      expect(res.data).toMatchObject({ created: true, sessionId: "new-id", name: sid });
      expect(spawnInput).toMatchObject({ id: "new-id", name: sid });
      expect(spawnInput!.resume).toBeUndefined();
    }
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
    expect(res.data.online).toBe(false);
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
