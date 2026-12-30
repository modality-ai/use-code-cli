import { describe, expect, it, spyOn } from "bun:test";
import { sessionsCommand } from "../sessions";
import { sessionCommand } from "../session";
import { formatTime } from "../../../lib/output/format";
import type { SessionsArgs } from "../sessions";
import { named } from "../../../lib/__tests__/named-cases";

describe("sessions", () => {
  it("lists every active session by default", async () => {
    const s1 = {
      pid: 1,
      sessionId: "s1",
      name: "alpha",
      cwd: "/w/alpha",
      startedAt: Date.now() - 60000,
      updatedAt: Date.now(),
      online: true,
      status: "busy",
    } as any;
    const s2 = {
      pid: 2,
      sessionId: "s2",
      name: "beta",
      cwd: "/w/beta",
      startedAt: Date.now() - 60000,
      updatedAt: Date.now(),
      online: true,
      status: "idle",
    } as any;
    const result = await sessionsCommand.create!({ readSessions: async () => [s1, s2] })({} as unknown as SessionsArgs);

    expect(result.success).toBe(true);
    const names = (result.data ?? []).map((r: any) => r.name);
    expect(names).toContain("alpha");
    expect(names).toContain("beta");
  });
  it("combines both filters", async () => {
    const both = { pid: 1, sessionId: "s1", name: "alpha-code", cwd: "/repo/code-alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const nameOnly = { pid: 2, sessionId: "s2", name: "alpha-other", cwd: "/repo/other", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const projectOnly = { pid: 3, sessionId: "s3", name: "beta-code", cwd: "/repo/code-beta", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const neither = { pid: 4, sessionId: "s4", name: "gamma-other", cwd: "/repo/other-gamma", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const result = await sessionsCommand.create!({ readSessions: async () => [both, nameOnly, projectOnly, neither] })({ "filter-name": "alpha", "filter-project": "code" } as unknown as SessionsArgs);

    expect(result.success).toBe(true);
    const names = (result.data ?? []).map((r: any) => r.name);
    expect(names).toContain("alpha-code");
    expect(names).not.toContain("alpha-other");
    expect(names).not.toContain("beta-code");
    expect(names).not.toContain("gamma-other");
  });
  it("honours explicit --json and --human output flags", async () => {
    const sess = { pid: 1, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "busy" } as any;
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      await sessionsCommand.create!({ readSessions: async () => [sess] })({ json: true } as any);
      expect(lines.some((l) => l.includes("state"))).toBe(false);

      lines.length = 0;
      await sessionsCommand.create!({ readSessions: async () => [sess] })({ human: true } as any);
      expect(lines.some((l) => l.includes("state"))).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });
  it("kills a live session's process", async () => {
    const sess = { pid: 123, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "busy" } as any;
    const killed: number[] = [];
    const result = await sessionCommand.create!({ readSessions: async () => [sess], killSession: (pid: number, signal: any) => { killed.push(pid); if (signal === 0) throw new Error("ESRCH"); } })({ target: "alpha", stop: true } as any);

    expect(result.success).toBe(true);
    expect(result.message).toMatch(/killed|terminated/i);
    expect([...new Set(killed)]).toEqual([123]);
  });
  it("forks the session's transcript and pins the original name", async () => {
    const sess = { pid: 1, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "busy" } as any;
    const result = await sessionCommand.create!({
        readSessions: async () => [sess],
        forkSession: async () => ({ newSessionId: "alpha-fork", transcriptPath: "/tmp/t", pinnedName: "alpha" }),
      })({ target: "alpha", duplicate: true } as any);

    expect(result.success).toBe(true);
    expect(result.message).toMatch(/alpha-fork|forked/i);
  });

  it("--waiting lists only waiting sessions, each needing you, with the PTY job when there is one", async () => {
    const waitingPty = { pid: 42001, sessionId: "s1", name: "waiting-pty", cwd: "/w/a", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "permission prompt" } as any;
    const waitingExternal = { pid: 42002, sessionId: "s2", name: "waiting-external", cwd: "/w/b", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "permission prompt" } as any;
    const idle = { pid: 42003, sessionId: "s3", name: "idle", cwd: "/w/c", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const result = await sessionsCommand.create!({
      readSessions: async () => [waitingPty, waitingExternal, idle],
      listJobs: async () => [{ jobId: "pty-1-42001", pid: 42001, live: true, reachable: true }] as any,
    })({ waiting: true, json: true } as unknown as SessionsArgs);

    expect(result.success).toBe(true);
    const rows = result.data ?? [];
    expect(rows.map((r: any) => r.name)).toEqual(["waiting-pty", "waiting-external"]);
    expect(rows[0]).toMatchObject({ needsYou: true, jobId: "pty-1-42001" });
    expect(rows[1]).toMatchObject({ needsYou: true, jobId: null });
  });

  it("reports an idle session that asked a question as needing you", async () => {
    const asked = { pid: 42010, sessionId: "q1", name: "asked", cwd: "/w/q", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle" } as any;
    const busy = { pid: 42011, sessionId: "q2", name: "busy", cwd: "/w/q", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "busy" } as any;
    const read: string[] = [];
    const result = await sessionsCommand.create!({
      readSessions: async () => [asked, busy],
      readTranscriptMeta: async () => ({}),
      listJobs: async () => [{ jobId: "pty-1-42010", pid: 42010, live: true, reachable: true }] as any,
      readAskedQuestion: async (s: any) => {
        read.push(s.sessionId);
        return "Which commands come after session-info?";
      },
    })({ json: true } as unknown as SessionsArgs);

    // Only the idle session's transcript is read; busy means the turn moved on.
    expect(read).toEqual(["q1"]);
    const [a, b] = result.data;
    expect(a).toMatchObject({ status: "idle", waitingKind: "question", waitingLabel: "Asked you a question", asksUser: "Which commands come after session-info?", needsYou: true });
    expect(b).toMatchObject({ status: "busy", waitingKind: null, asksUser: null, needsYou: false });
  });

  it("--waiting gives a job id only for a live job with a reachable control socket", async () => {
    await named("a waiting session needs you whatever its reason", async () => {
      const sess = { pid: 42005, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "user input" } as any;
      const result = await sessionsCommand.create!({
        readSessions: async () => [sess],
        listJobs: async () => [{ jobId: "pty-1-42005", pid: 42005, live: true, reachable: true }] as any,
      })({ waiting: true, json: true } as unknown as SessionsArgs);

      expect(result.data[0]).toMatchObject({ needsYou: true, jobId: "pty-1-42005" });
    });
    await named("gives no jobId for a live job without a reachable control socket", async () => {
      const sess = { pid: 42008, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "permission prompt" } as any;
      const result = await sessionsCommand.create!({
        readSessions: async () => [sess],
        listJobs: async () => [{ jobId: "pty-1-42008", pid: 42008, live: true, reachable: false }] as any,
      })({ waiting: true, json: true } as unknown as SessionsArgs);

      expect(result.data[0].jobId).toBeNull();
    });
    await named("gives no jobId for a session whose PTY job has exited", async () => {
      const sess = { pid: 42006, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "permission prompt" } as any;
      const result = await sessionsCommand.create!({
        readSessions: async () => [sess],
        listJobs: async () => [{ jobId: "pty-1-42006", pid: 42006, live: false, reachable: false }] as any,
      })({ waiting: true, json: true } as unknown as SessionsArgs);

      expect(result.data[0].jobId).toBeNull();
    });
  });

  it("--waiting for people: the shared wording, a stale mark and where to answer", async () => {
    await named("--waiting shows the shared waiting wording in the why column, not Claude Code's raw string", async () => {
      const sess = { pid: 42011, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "input needed: pick a branch" } as any;
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      try {
        await sessionsCommand.create!({
          readSessions: async () => [sess],
          listJobs: async () => [] as any,
        })({ waiting: true, human: true } as unknown as SessionsArgs);
      } finally {
        console.log = originalLog;
      }
      const table = lines.join("\n");
      expect(table).toContain("why");
      expect(table).toContain("Waiting for your input in the terminal · input needed: pick a branch");
      expect(table).not.toMatch(/\bwhy\b[^\n]*\|\s*input needed\s*\|/);
    });
    await named("--waiting detail marks a stale waiting reason instead of dropping it", async () => {
      const old = Date.now() - 11 * 60 * 1000;
      const sess = { pid: 42012, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: old, updatedAt: old, online: true, status: "waiting", waitingFor: "permission prompt" } as any;
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      try {
        await sessionsCommand.create!({
          readSessions: async () => [sess],
          listJobs: async () => [] as any,
        })({ waiting: true, human: true } as unknown as SessionsArgs);
      } finally {
        console.log = originalLog;
      }
      expect(lines.join("\n")).toContain("waiting: Waiting for approval in the terminal · permission prompt (maybe stale)");
    });
    await named("shows the jobId and where to answer in --waiting human output", async () => {
      const sess = { pid: 42007, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "permission prompt" } as any;
      const external = { pid: 42009, sessionId: "s2", name: "beta", cwd: "/w/beta", startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "waiting", waitingFor: "input needed" } as any;
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      try {
        await sessionsCommand.create!({
          readSessions: async () => [sess, external],
          listJobs: async () => [{ jobId: "pty-1-42007", pid: 42007, live: true, reachable: true }] as any,
        })({ waiting: true, human: true } as unknown as SessionsArgs);
      } finally {
        console.log = originalLog;
      }
      const table = lines.join("\n");
      expect(table).not.toContain("approvable");
      expect(table).toContain("answer in: PTY job pty-1-42007 — check the prompt first: use-code-cli pty-screen pty-1-42007");
      expect(table).toContain("answer in: its own terminal (not a live use-code-cli PTY job)");
    });
  });

  it("a searched session shows its update time in local time, or a dash when it is invalid", async () => {
    await named("shows each searched session's update time in machine-local time under the table", async () => {
      const updatedAt = Date.parse("2026-11-28T08:14:40.729Z");
      const sess = { pid: 42009, sessionId: "s1", name: "alpha", cwd: "/w/alpha", startedAt: updatedAt - 60000, updatedAt, online: true, status: "idle" } as any;
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      try {
        await sessionsCommand.create!({
          readSessions: async () => [sess],
          readTranscriptMeta: async () => ({}),
          searchTranscript: async () => ({ matches: 1, line: 7, snippet: "test" }),
          listJobs: async () => [] as any,
        })({ search: "test", human: true } as unknown as SessionsArgs);
      } finally {
        console.log = originalLog;
      }
      const output = lines.join("\n");
      expect(output).toContain(`  updated: ${formatTime(updatedAt)}`);
      expect(output).toMatch(/  updated: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    });
    await named("shows an em dash when a searched session's update time is invalid", async () => {
      const sess = { pid: 42010, sessionId: "s2", name: "beta", cwd: "/w/beta", startedAt: Date.now(), updatedAt: "2026-11-28T08:14:40.729Z", online: true, status: "idle" } as any;
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      const parseSpy = spyOn(Date, "parse").mockReturnValue(NaN);
      try {
        await sessionsCommand.create!({
          readSessions: async () => [sess],
          readTranscriptMeta: async () => ({}),
          searchTranscript: async () => ({ matches: 1, line: 7, snippet: "test" }),
          listJobs: async () => [] as any,
        })({ search: "test", human: true } as unknown as SessionsArgs);
      } finally {
        parseSpy.mockRestore();
        console.log = originalLog;
      }
      const output = lines.join("\n");
      expect(output).toContain("  updated: —");
      expect(output).not.toContain("Invalid Date");
    });
  });
});

describe("sessions launchedBy", () => {
  const base = (over: Record<string, unknown>) => ({
    pid: 43001, sessionId: "s1", name: "alpha", cwd: "/w/a",
    startedAt: Date.now(), updatedAt: Date.now(), online: true, status: "idle", ...over,
  }) as any;

  it("launchedBy and ptyJobId tell a pty launch from any other", async () => {
    await named("marks a session whose process tree belongs to a pty job", async () => {
      const result = await sessionsCommand.create!({
        readSessions: async () => [base({ pid: 43001 })],
        listJobs: async () => [] as any,
        findPtyLaunch: async (pid) => (pid === 43001 ? { pid: 43001, jobId: "pty-1-43001" } : undefined),
      })({ json: true } as unknown as SessionsArgs);

      expect(result.data[0]).toMatchObject({ launchedBy: "pty", ptyJobId: "pty-1-43001" });
    });
    await named("is a pty launch with a null ptyJobId when the job record has no id", async () => {
      const result = await sessionsCommand.create!({
        readSessions: async () => [base({ pid: 43006 })],
        listJobs: async () => [] as any,
        findPtyLaunch: async (pid) => ({ pid: pid as number }),
      })({ json: true } as unknown as SessionsArgs);

      expect(result.data[0]).toMatchObject({ launchedBy: "pty", ptyJobId: null });
    });
    await named("leaves a session started outside a terminal unmarked", async () => {
      const result = await sessionsCommand.create!({
        readSessions: async () => [base({ pid: 43002 })],
        listJobs: async () => [] as any,
        findPtyLaunch: async () => undefined,
      })({ json: true } as unknown as SessionsArgs);

      expect(result.data[0].launchedBy).toBeNull();
      expect(result.data[0].ptyJobId).toBeNull();
    });
  });

  it("does not probe a pty job for an offline session", async () => {
    const seen: Array<number | null | undefined> = [];
    const result = await sessionsCommand.create!({
      readSessions: async () => [base({ pid: 43004, online: false })],
      listJobs: async () => [] as any,
      // Mirrors the real signature: a null pid is never a pty launch.
      findPtyLaunch: async (pid) => { seen.push(pid); return pid ? { pid } : undefined; },
    })({ all: true, json: true } as unknown as SessionsArgs);

    // Offline sessions pass null, never their stale pid.
    expect(seen).toEqual([null]);
    expect(result.data[0].launchedBy).toBeNull();
  });

  it("reuses the already-fetched job list instead of reading it again", async () => {
    let reads = 0;
    await sessionsCommand.create!({
      readSessions: async () => [base({ pid: 43005 })],
      listJobs: async () => { reads++; return [] as any; },
      findPtyLaunch: async (_pid, deps) => {
        // The deps carry the same list, so a caller never re-reads pty state.
        expect(await deps?.listJobs?.()).toEqual([]);
        return undefined;
      },
    })({ json: true } as unknown as SessionsArgs);

    expect(reads).toBe(1);
  });
});
