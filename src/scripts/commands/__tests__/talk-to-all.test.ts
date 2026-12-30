import { describe, expect, it } from "bun:test";
import type { LiveSession } from "../../../lib/peer";
import { talkToAllCommand } from "../talk-to-all";
import { named } from "../../../lib/__tests__/named-cases";

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    pid: 100,
    sessionId: "sid-100",
    name: "po",
    cwd: "/w/one",
    status: "running",
    updatedAt: Date.now(),
    ...overrides,
  } as LiveSession;
}

function makeDeps(
  sessions: LiveSession[],
  opts: { ancestors?: number[]; failFor?: number[]; held?: number[]; queueFails?: boolean; sender?: LiveSession } = {},
) {
  const delivered: Array<{ pid: number; message: string }> = [];
  const queued: Array<{ pid: number; body: string }> = [];
  const drainers: number[] = [];
  return {
    delivered,
    queued,
    drainers,
    deps: {
      liveSessions: async () => sessions,
      ancestorPids: () => new Set(opts.ancestors ?? []),
      readTranscriptMeta: async (s: LiveSession) => ({ hero: (s as any).hero ?? null }),
      send: {
        currentSession: async () => opts.sender,
        cleanRepliesForSender: async () => 0,
        deliver: async (s: LiveSession, message: string) => {
          if (opts.failFor?.includes(s.pid)) throw new Error("unreachable");
          delivered.push({ pid: s.pid, message });
          return `msg-${s.pid}`;
        },
        readTargetHold: async (pid: number) => (opts.held?.includes(pid) ? { targetPid: pid, at: 0 } : undefined),
        enqueueHold: async (input: { targetPid: number; body: string; id?: string }) => {
          if (opts.queueFails) throw new Error("disk full");
          queued.push({ pid: input.targetPid, body: input.body });
          return { id: input.id ?? "q", seq: 1, targetPid: input.targetPid, body: input.body, enqueuedAt: 0, attempts: 0, status: "queued" as const };
        },
        startHoldDrainer: (pid: number) => {
          drainers.push(pid);
          return 1;
        },
      },
    },
  };
}

function run(args: Record<string, unknown>, deps: any) {
  return (talkToAllCommand.create as any)(deps)(args);
}

describe("talk-to-all command", () => {
  it("delivers to every live session and reports the count", async () => {
    const { deps, delivered } = makeDeps([session({ pid: 1 }), session({ pid: 2 })]);
    const result = await run({ message: "hi" }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1, 2]);
    expect(result).toMatchObject({ success: true });
    expect(result.message).toContain("Sent to 2/2 active sessions");
    expect(result.data).toEqual([
      { ok: true, pid: 1, name: "po", msgId: expect.any(String), error: "" },
      { ok: true, pid: 2, name: "po", msgId: expect.any(String), error: "" },
    ]);
  });

  it("skips the session that sends, unless self is set", async () => {
    await named("skips the calling session's ancestors by default", async () => {
      const { deps, delivered } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { ancestors: [2] });
      await run({ message: "hi" }, deps);
      expect(delivered.map((d) => d.pid)).toEqual([1]);
    });
    await named("includes the caller when self is set", async () => {
      const { deps, delivered } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { ancestors: [2] });
      await run({ message: "hi", self: true }, deps);
      expect(delivered.map((d) => d.pid)).toEqual([1, 2]);
    });
  });

  it("fails when there is nothing to send to", async () => {
    const { deps } = makeDeps([], {});
    const result = await run({ message: "hi" }, deps);
    expect(result).toMatchObject({ success: false });
    expect(result.message).toContain("No active sessions");
  });

  it("filters by name, and by the hero in the transcript", async () => {
    await named("filters by name", async () => {
      const { deps, delivered } = makeDeps([
        session({ pid: 1, name: "po-use-code-cli" }),
        session({ pid: 2, name: "other" }),
      ]);
      await run({ message: "hi", "filter-name": "po" }, deps);
      expect(delivered.map((d) => d.pid)).toEqual([1]);
    });
    await named("filters by hero read from the transcript", async () => {
      const { deps, delivered } = makeDeps([
        session({ pid: 1, hero: "JAMES" } as any),
        session({ pid: 2, hero: "VIPER" } as any),
      ]);
      await run({ message: "hi", "filter-hero": "james" }, deps);
      expect(delivered.map((d) => d.pid)).toEqual([1]);
    });
  });

  it("reports each target that could not be reached or queued, and fails when none was", async () => {
    await named("reports partial failures but still succeeds when some were sent", async () => {
      const { deps } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { failFor: [2] });
      const result = await run({ message: "hi" }, deps);
      expect(result.success).toBe(true);
      expect(result.message).toContain("Sent to 1/2");
      expect(result.message).toContain("FAIL  po (pid 2): unreachable");
    });
    await named("fails when every delivery fails", async () => {
      const { deps } = makeDeps([session({ pid: 1 })], { failFor: [1] });
      const result = await run({ message: "hi" }, deps);
      expect(result.success).toBe(false);
      expect(result.message).toContain("Sent to 0/1");
    });
    await named("reports a target whose message could not be queued as FAIL", async () => {
      const { deps } = makeDeps([session({ pid: 1, status: "idle" }), session({ pid: 2, status: "busy" })], { queueFails: true });
      const result = await run({ message: "hi" }, deps);
      expect(result.success).toBe(true);
      expect(result.message).toContain("Sent to 1/2");
      expect(result.message).toContain("FAIL  po (pid 2): could not queue the message");
    });
  });

  it("holds a busy or waiting target instead of delivering into its running turn", async () => {
    const { deps, delivered, queued, drainers } = makeDeps([
      session({ pid: 1, status: "idle" }),
      session({ pid: 2, status: "busy" }),
      session({ pid: 3, status: "waiting" }),
    ]);
    const result = await run({ message: "hi" }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1]);
    expect(queued.map((q) => q.pid)).toEqual([2, 3]);
    expect(drainers).toEqual([2, 3]);
    expect(result.success).toBe(true);
    expect(result.message).toContain("Sent to 3/3 active sessions (2 queued until idle)");
    expect(result.message).toContain("queued po (pid 2): busy, delivered when idle");
    expect(result.data[1]).toMatchObject({ ok: true, pid: 2, queued: true, queueId: expect.any(String) });
  });

  it("holds an idle target that is mid-interrupt, without starting a drainer", async () => {
    const { deps, delivered, queued, drainers } = makeDeps([session({ pid: 1, status: "idle" })], { held: [1] });
    await run({ message: "hi" }, deps);
    expect(delivered).toEqual([]);
    expect(queued.map((q) => q.pid)).toEqual([1]);
    expect(drainers).toEqual([]);
  });

  it("broadcasts one-way: no reply instruction even with a known sender", async () => {
    const sender = session({ pid: 9, sessionId: "sid-9", name: "sender", messagingSocketPath: "/tmp/s.sock" } as any);
    const { deps, delivered, queued } = makeDeps(
      [session({ pid: 1, status: "idle" }), session({ pid: 2, status: "busy" })],
      { sender },
    );
    await run({ message: "status please" }, deps);
    expect(delivered.map((d) => d.message)).toEqual(["status please"]);
    expect(queued.map((q) => q.body)).toEqual(["status please"]);
  });
});
