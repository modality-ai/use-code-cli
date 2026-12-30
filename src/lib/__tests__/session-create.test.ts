import { describe, expect, it } from "bun:test";
import { findExistingSession } from "../session-create-verify";
import { sameProject } from "../session-create";
import { makeSession, PROJECT_CWD, PROJECT_DIR } from "./session-fixture";
import { inTurn } from "./named-cases";

describe("findExistingSession", () => {
  it("an id match wins over a name, and an id of another session is a conflict", () => inTurn({
    "id match": async () => {
      const sessions = [makeSession({ sessionId: "abc", name: "demo" })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        id: "abc",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.reason).toBe("id-found");
      expect(res.session?.sessionId).toBe("abc");
    },
    "id match wins over an exact name match": async () => {
      const sessions = [
        makeSession({ sessionId: "target", name: "other", updatedAt: 1 }),
        makeSession({ sessionId: "other", name: "demo", updatedAt: 100 }),
      ];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        id: "target",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.reason).toBe("id-found");
      expect(res.session?.sessionId).toBe("target");
    },
    "id-conflict": async () => {
      const sessions = [makeSession({ sessionId: "other", name: "demo" })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        id: "missing",
        sessions,
      });
      expect(res.found).toBe(false);
      expect(res.reason).toBe("id-conflict");
    },
  }));

  it("a name matches in the same project only, offline sessions included", () => inTurn({
    "name match": async () => {
      const sessions = [makeSession({ sessionId: "s1", name: "demo" })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.reason).toBe("name-found");
      expect(res.session?.sessionId).toBe("s1");
    },
    "offline included": async () => {
      const sessions = [makeSession({ sessionId: "off1", name: "demo", online: false })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.session?.sessionId).toBe("off1");
    },
    "not-found": async () => {
      const sessions = [makeSession({ sessionId: "s1", name: "other" })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(false);
      expect(res.reason).toBe("not-found");
    },
    "different project same basename is not found": async () => {
      const otherCwd = "/b/proj";
      const sessions = [makeSession({ sessionId: "other", name: "demo", cwd: otherCwd })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(false);
      expect(res.reason).toBe("not-found");
    },
  }));

  it("of several with one name: online first, then the newest, then the sessionId", () => inTurn({
    "multiple same-name newest wins": async () => {
      const sessions = [
        makeSession({ sessionId: "old", name: "demo", updatedAt: 5 }),
        makeSession({ sessionId: "new", name: "demo", updatedAt: 10 }),
      ];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.session?.sessionId).toBe("new");
    },
    "online session wins over newer offline duplicate": async () => {
      const sessions = [
        makeSession({ sessionId: "live", name: "demo", updatedAt: 5, online: true }),
        makeSession({ sessionId: "stale", name: "demo", updatedAt: 10, online: false }),
      ];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.session?.sessionId).toBe("live");
    },
    "tie-break by sessionId": async () => {
      const sessions = [
        makeSession({ sessionId: "b", name: "demo", updatedAt: 10 }),
        makeSession({ sessionId: "a", name: "demo", updatedAt: 10 }),
      ];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.session?.sessionId).toBe("a");
    },
  }));
});

describe("sameProject", () => {
  it("sameProject compares cwd, projectDir, encoded cwd and latest cwd", () => inTurn({
    "matches by cwd equality": () => {
      expect(sameProject(makeSession({ cwd: PROJECT_CWD }), PROJECT_CWD, PROJECT_DIR)).toBe(true);
    },
    "matches by projectDir equality": () => {
      expect(sameProject(makeSession({ cwd: PROJECT_DIR }), PROJECT_CWD, PROJECT_DIR)).toBe(true);
    },
    "matches via encodeProjectDir of a candidate": () => {
      const s = makeSession({ cwd: "/tmp/proj" });
      expect(sameProject(s, "/different/cwd", PROJECT_DIR)).toBe(true);
    },
    "matches via latestCwd": () => {
      const s = makeSession({ cwd: "/other", latestCwd: PROJECT_CWD });
      expect(sameProject(s, PROJECT_CWD, PROJECT_DIR)).toBe(true);
    },
    "returns false for unrelated project": () => {
      const s = makeSession({ cwd: "/b/proj", latestCwd: "/b/proj" });
      expect(sameProject(s, PROJECT_CWD, PROJECT_DIR)).toBe(false);
    },
    "skips malformed candidate without throwing": () => {
      const s = makeSession({ cwd: "\x00bad", latestCwd: PROJECT_CWD });
      expect(() => sameProject(s, PROJECT_CWD, PROJECT_DIR)).not.toThrow();
      expect(sameProject(s, PROJECT_CWD, PROJECT_DIR)).toBe(true);
    },
  }));
});

describe("findExistingSession extra branches", () => {
  it("findExistingSession: duplicate ids, an empty id, and the latest cwd", () => inTurn({
    "duplicate session ids resolve deterministically": async () => {
      const sessions = [
        makeSession({ sessionId: "dup", name: "demo", updatedAt: 10 }),
        makeSession({ sessionId: "dup", name: "demo", updatedAt: 10 }),
      ];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.session?.sessionId).toBe("dup");
    },
    "empty id falls through to name matching": async () => {
      const sessions = [makeSession({ sessionId: "s1", name: "demo" })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        id: "",
        sessions,
      });
      expect(res.found).toBe(true);
      expect(res.reason).toBe("name-found");
    },
    "sameProject latestCwd path through findExistingSession": async () => {
      const sessions = [makeSession({ sessionId: "x", name: "demo", cwd: "/other", latestCwd: PROJECT_CWD })];
      const res = await findExistingSession({
        projectCwd: PROJECT_CWD,
        projectDir: PROJECT_DIR,
        name: "demo",
        sessions,
      });
      expect(res.found).toBe(true);
    },
  }));
});
