import { describe, expect, it } from "bun:test";
import type { LiveSession } from "../../../lib/peer";
import { talkToAllCommand } from "../talk-to-all";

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

function makeDeps(sessions: LiveSession[], opts: { ancestors?: number[]; failFor?: number[] } = {}) {
  const delivered: Array<{ pid: number; message: string }> = [];
  return {
    delivered,
    deps: {
      liveSessions: async () => sessions,
      ancestorPids: () => new Set(opts.ancestors ?? []),
      resolveSender: async () => null,
      readTranscriptMeta: async (s: LiveSession) => ({ hero: (s as any).hero ?? null }),
      deliver: async (s: LiveSession, message: string) => {
        if (opts.failFor?.includes(s.pid)) throw new Error("unreachable");
        delivered.push({ pid: s.pid, message });
        return `msg-${s.pid}`;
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
      { ok: true, pid: 1, name: "po", msgId: "msg-1", error: "" },
      { ok: true, pid: 2, name: "po", msgId: "msg-2", error: "" },
    ]);
  });

  it("skips the calling session's ancestors by default", async () => {
    const { deps, delivered } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { ancestors: [2] });
    await run({ message: "hi" }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1]);
  });

  it("includes the caller when self is set", async () => {
    const { deps, delivered } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { ancestors: [2] });
    await run({ message: "hi", self: true }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1, 2]);
  });

  it("fails when there is nothing to send to", async () => {
    const { deps } = makeDeps([], {});
    const result = await run({ message: "hi" }, deps);
    expect(result).toMatchObject({ success: false });
    expect(result.message).toContain("No active sessions");
  });

  it("filters by name", async () => {
    const { deps, delivered } = makeDeps([
      session({ pid: 1, name: "po-use-code-cli" }),
      session({ pid: 2, name: "other" }),
    ]);
    await run({ message: "hi", "filter-name": "po" }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1]);
  });

  it("filters by hero read from the transcript", async () => {
    const { deps, delivered } = makeDeps([
      session({ pid: 1, hero: "JAMES" } as any),
      session({ pid: 2, hero: "VIPER" } as any),
    ]);
    await run({ message: "hi", "filter-hero": "james" }, deps);
    expect(delivered.map((d) => d.pid)).toEqual([1]);
  });

  it("reports partial failures but still succeeds when some were sent", async () => {
    const { deps } = makeDeps([session({ pid: 1 }), session({ pid: 2 })], { failFor: [2] });
    const result = await run({ message: "hi" }, deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("Sent to 1/2");
    expect(result.message).toContain("FAIL  po (pid 2): unreachable");
  });

  it("fails when every delivery fails", async () => {
    const { deps } = makeDeps([session({ pid: 1 })], { failFor: [1] });
    const result = await run({ message: "hi" }, deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("Sent to 0/1");
  });
});
