import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { inTurn } from "../../../../../lib/__tests__/named-cases";
// Session pid 1001 is a child of pty job 1000 (the `bash -lic` shell).
const SESSION_PID = 1001;
const JOB_PID = 1000;
const parents: Record<number, number> = { [SESSION_PID]: JOB_PID, [JOB_PID]: 900 };

const resetSessions = await bunMockModule(
  new URL("../../../../../lib/sessions", import.meta.url).pathname,
  () => ({
    readSessions: async () => [
      { sessionId: "s1", name: "alpha", pid: SESSION_PID, cwd: "/repo", online: true, status: "idle", stopped: false },
    ],
    findSessionsFuzzy: (all: any[], name: string) => all.filter((s) => s.name === name),
    findOfflineTranscriptPath: async () => null,
    processId: () => undefined,
    readTranscriptMeta: async () => ({}),
  }),
);

const resetProcessInfo = await bunMockModule(
  new URL("../../../../../lib/process-info", import.meta.url).pathname,
  () => ({ parentPid: (pid: number) => parents[pid], isProcessStopped: () => false }),
);

const resetPty = await bunMockModule(
  new URL("../../../../../lib/pty", import.meta.url).pathname,
  () => ({
    listJobs: async () => [{ jobId: "pty-1", pid: JOB_PID, kind: "session" }],
  }),
);

// session-pty-id imports process-info statically, so it must load after the mocks;
// matching is an ancestor check, so liveness of the job pid is stubbed here.
// Restored in afterAll: bun runs every test file in one process.
const originalKill = process.kill;
process.kill = (() => true) as any;
const { fetchSessionData } = await import("../session-data");

afterAll(() => {
  process.kill = originalKill;
  resetSessions();
  resetProcessInfo();
  resetPty();
});

describe("launchedBy on the session payload", () => {
  it("pty for a pid under a pty job, else null", () => inTurn({
    "marks a session whose pid is in the pty job tree (statusOnly)": async () => {
      const res = await fetchSessionData("alpha", { includeEntries: false });
      expect(res.success).toBe(true);
      expect(res.data?.launchedBy).toBe("pty");
    },
    "is null for a session outside the pty job tree": async () => {
      const saved = parents[SESSION_PID];
      parents[SESSION_PID] = 5000;
      try {
        const res = await fetchSessionData("alpha", { includeEntries: false });
        expect(res.data?.launchedBy).toBeNull();
      } finally {
        parents[SESSION_PID] = saved!;
      }
    },
  }));

});
