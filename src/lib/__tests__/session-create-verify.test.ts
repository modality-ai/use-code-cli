import { describe, expect, it } from "bun:test";
import { encodeProjectDir } from "../sessions";
import { waitForSpawnedSession } from "../session-create-verify";
import type { SessionInfo } from "../sessions";
import { inTurn } from "./named-cases";

const UUID = "123e4567-e89b-42d3-a456-426614174000";
const PROJECT_CWD = "/tmp/proj";
const PROJECT_DIR = encodeProjectDir(PROJECT_CWD);

describe("waitForSpawnedSession", () => {
  it("finds the new session by id, or by its name", () => inTurn({
    "poll success": async () => {
      const s = { sessionId: UUID, cwd: PROJECT_CWD, updatedAt: 1, online: true } as SessionInfo;
      let calls = 0;
      const res = await waitForSpawnedSession({
        expectedId: UUID,
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        readSessions: async () => {
          calls += 1;
          return calls >= 2 ? [s] : [];
        },
        sleep: async () => {},
        now: (() => {
          let t = 0;
          return () => (t += 10);
        })(),
        timeoutMs: 1000,
      });
      expect(res.success).toBe(true);
      expect(res.session?.sessionId).toBe(UUID);
    },
    "accepts an agent-chosen id when the spawned name matches": async () => {
      const s = { sessionId: "agent-chosen-id", name: "demo", cwd: PROJECT_CWD, updatedAt: 1, online: true } as SessionInfo;
      const res = await waitForSpawnedSession({
        expectedId: UUID,
        expectedName: "demo",
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        readSessions: async () => [s],
        sleep: async () => {},
        now: () => 100000,
        timeoutMs: 10,
      });
      expect(res.success).toBe(true);
      expect(res.session?.sessionId).toBe("agent-chosen-id");
    },
  }));

  it("times out with the log path; another project's or an offline session is not it", () => inTurn({
    "timeout failure includes logPath": async () => {
      const res = await waitForSpawnedSession({
        expectedId: UUID,
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        readSessions: async () => [],
        sleep: async () => {},
        now: () => 0,
        timeoutMs: 10,
        logPath: "/tmp/log",
      });
      expect(res.success).toBe(false);
      expect(res.logPath).toBe("/tmp/log");
      expect(res.message).toContain("Timed out");
    },
    "project mismatch ignored": async () => {
      const s = { sessionId: UUID, cwd: "/other/proj", updatedAt: 1, online: true } as SessionInfo;
      const res = await waitForSpawnedSession({
        expectedId: UUID,
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        readSessions: async () => [s],
        sleep: async () => {},
        now: () => 100000,
        timeoutMs: 10,
      });
      expect(res.success).toBe(false);
    },
    "offline session is not live": async () => {
      const s = { sessionId: UUID, cwd: PROJECT_CWD, updatedAt: 1, online: false } as SessionInfo;
      const res = await waitForSpawnedSession({
        expectedId: UUID,
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        readSessions: async () => [s],
        sleep: async () => {},
        now: () => 100000,
        timeoutMs: 10,
      });
      expect(res.success).toBe(false);
    },
  }));
});
