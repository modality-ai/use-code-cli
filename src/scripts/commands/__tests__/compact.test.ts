import { afterAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { bunMockModule } from "modality-bun-kit";
import type { SessionInfo } from "../../../lib/sessions";
import { named } from "../../../lib/__tests__/named-cases";

const sessions: SessionInfo[] = [];
let allSessions: SessionInfo[] = sessions;
let transcript: string | undefined = "/tmp/transcript.jsonl";
let compressError: Error | undefined;
let compressArgs: unknown[] | undefined;

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    pid: 1,
    sessionId: "sid-1",
    name: "po",
    cwd: "/w/one",
    startedAt: 1,
    updatedAt: 1,
    online: true,
    ...overrides,
  } as SessionInfo;
}

const resetSessions = await bunMockModule(
  join(import.meta.dir, "../../../lib/sessions"),
  () => ({
    readSessions: async (all: boolean) => (all ? allSessions : allSessions.filter((s) => s.online)),
    findSessions: (list: SessionInfo[], target: string) =>
      list.filter((s) => s.name === target || s.sessionId === target || String(s.pid) === target),
    transcriptPath: async (s: SessionInfo) => (s.sessionId === "no-transcript" ? undefined : transcript),
    compressTranscript: async (...args: unknown[]) => {
      compressArgs = args;
      if (compressError) throw compressError;
      return { originalBytes: 1000, newBytes: 100, entries: 5 };
    },
    sessionLabel: (s: SessionInfo) => s.name ?? s.sessionId,
  }),
  import.meta.dir,
);

const { compactCommand } = await import("../compact");

function run(args: Record<string, unknown>) {
  return (compactCommand.execute as any)(args);
}

afterAll(() => {
  resetSessions();
});

describe("compact command", () => {
  it("fails for an unknown or ambiguous target, and for a session with no transcript", async () => {
    await named("fails when no session matches", async () => {
      allSessions = [];
      const result = await run({ target: "nope" });
      expect(result).toMatchObject({ success: false });
      expect(result.message).toContain('No session matches "nope"');
    });
    await named("fails on an ambiguous target", async () => {
      allSessions = [session({ pid: 1, sessionId: "a" }), session({ pid: 2, sessionId: "b" })];
      const result = await run({ target: "po" });
      expect(result).toMatchObject({ success: false });
      expect(result.message).toContain("ambiguous");
    });
    await named("fails when the session has no transcript", async () => {
      allSessions = [session({ sessionId: "no-transcript" })];
      const result = await run({ target: "no-transcript" });
      expect(result).toMatchObject({ success: false, message: "No transcript found for session po." });
    });
  });

  it("compacts the transcript of the target, passing the summary, and reports the reduction", async () => {
    await named("compacts the transcript and reports the byte reduction", async () => {
      allSessions = [session()];
      compressArgs = undefined;
      const result = await run({ target: "po" });
      expect(result.success).toBe(true);
      expect(result.message).toContain("1,000 → 100 bytes (5 entries)");
      expect(result.data).toMatchObject({ sessionId: "sid-1", transcriptPath: "/tmp/transcript.jsonl", entries: 5 });
      expect(compressArgs).toEqual(["/tmp/transcript.jsonl", undefined, "/w/one"] as any);
    });
    await named("passes the summary through", async () => {
      allSessions = [session()];
      compressArgs = undefined;
      await run({ target: "po", summary: "recap" } as any);
      expect((compressArgs as any)?.[1]).toBe("recap");
    });
  });

  it("falls back to offline sessions when no live match is found", async () => {
    allSessions = [session({ online: false })];
    expect((await run({ target: "po" })).success).toBe(true);
  });

  it("propagates a compression failure", async () => {
    allSessions = [session()];
    compressError = new Error("disk full");
    try {
      await expect(run({ target: "po" })).rejects.toThrow("disk full");
    } finally {
      compressError = undefined;
    }
  });
});
