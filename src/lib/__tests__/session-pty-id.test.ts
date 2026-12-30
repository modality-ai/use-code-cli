import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPtyJob, findPtyLaunch, findPtyLaunchForSession, isPtyLaunched, matchPtyJob } from "../session-pty-id";
import type { SessionInfo } from "../sessions";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

// The pty job runs `bash -lic <command>`, so the recorded pid is the shell and
// the Claude process is a descendant, not the job pid itself.
const SHELL = 1000;
const CLAUDE = 1001;

const parents: Record<number, number> = { [CLAUDE]: SHELL, [SHELL]: 900 };
const parentOf = (pid: number) => parents[pid];
const alive = () => true;

describe("matchPtyJob", () => {
  it("matches a live pty job's own process or a descendant, nothing else", () => inTurn({
    "matches when the session pid is a pty job pid": () => {
      expect(matchPtyJob(SHELL, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(true);
    },
    "matches a descendant of a pty job (claude child of the pty shell)": () => {
      expect(matchPtyJob(CLAUDE, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(true);
    },
    "does not match an unrelated process": () => {
      expect(matchPtyJob(5000, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(false);
    },
    "does not match an empty job list": () => {
      expect(matchPtyJob(CLAUDE, [], { parentPid: parentOf, isAlive: alive })).toBe(false);
    },
    "ignores a stale (dead) job record": () => {
      expect(matchPtyJob(CLAUDE, [{ pid: SHELL }], { parentPid: parentOf, isAlive: () => false })).toBe(false);
    },
    "rejects an invalid pid and tolerates a missing parent": () => {
      expect(matchPtyJob(0, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(false);
      expect(matchPtyJob(7000, [{ pid: SHELL }], { isAlive: alive })).toBe(false);
    },
  }));

  it("the ancestor walk ends on a cycle and at its depth limit", () => inTurn({
    "stops on a parent cycle": () => {
      const cyclic = (pid: number) => (pid === 1 ? 2 : 1);
      expect(matchPtyJob(1, [{ pid: SHELL }], { parentPid: cyclic, isAlive: alive })).toBe(false);
    },
    "caps the ancestor walk at MAX_ANCESTOR_DEPTH": () => {
      // A chain one hop too long: the job pid sits 10 levels above the session,
      // beyond the 8-level cap, so the walk stops before reaching it.
      const deep = (pid: number) => (pid > 1 ? pid - 1 : undefined);
      expect(matchPtyJob(10, [{ pid: 1 }], { parentPid: deep, isAlive: alive })).toBe(false);
      // The same chain within the cap still matches.
      expect(matchPtyJob(5, [{ pid: 1 }], { parentPid: deep, isAlive: alive })).toBe(true);
    },
  }));
});

describe("findPtyJob", () => {
  it("findPtyJob reports the pid, and the job id when there is one", () => inTurn({
    "reports the matched job's pid and job id": () => {
      expect(
        findPtyJob(CLAUDE, [{ pid: SHELL, jobId: "pty-1-1000" }], { parentPid: parentOf, isAlive: alive }),
      ).toEqual({ pid: SHELL, jobId: "pty-1-1000" });
    },
    "omits the job id when the record has none": () => {
      expect(findPtyJob(SHELL, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toEqual({
        pid: SHELL,
      });
    },
    "returns undefined for an unrelated or stale process": () => {
      const jobs = [{ pid: SHELL, jobId: "pty-1-1000" }];
      expect(findPtyJob(5000, jobs, { parentPid: parentOf, isAlive: alive })).toBeUndefined();
      expect(findPtyJob(CLAUDE, jobs, { parentPid: parentOf, isAlive: () => false })).toBeUndefined();
    },
  }));
});

describe("isPtyLaunched", () => {
  const deps = {
    parentPid: parentOf,
    isAlive: alive,
    listJobs: async () => [{ pid: SHELL }],
  };

  it("isPtyLaunched reads the job list only for a real pid, and survives its failure", () => inTurn({
    "reads the job list and matches": async () => {
      expect(await isPtyLaunched(CLAUDE, deps)).toBe(true);
      expect(await isPtyLaunched(5000, deps)).toBe(false);
    },
    "returns false for a missing pid without reading jobs": async () => {
      let calls = 0;
      const listJobs = async () => {
        calls++;
        return [{ pid: SHELL }];
      };
      expect(await isPtyLaunched(null, { ...deps, listJobs })).toBe(false);
      expect(await isPtyLaunched(undefined, { ...deps, listJobs })).toBe(false);
      expect(calls).toBe(0);
    },
    "swallows a job-list failure": async () => {
      const listJobs = async (): Promise<any[]> => {
        throw new Error("pty state unreadable");
      };
      expect(await isPtyLaunched(CLAUDE, { ...deps, listJobs })).toBe(false);
      expect(await findPtyLaunch(CLAUDE, { ...deps, listJobs })).toBeUndefined();
    },
  }));
});

const PO = {
  name: "po-use-code-cli",
  sessionId: "7ccee908-e80a-4a33-81b6-89cefe3eba84",
  pid: 15920,
  cwd: "/w/use-code-cli",
  online: true,
} as SessionInfo;
const TWIN = { ...PO, sessionId: "11111111-2222-4333-8444-555555555555", pid: 15999 } as SessionInfo;
const OFFLINE = { name: "old-one", sessionId: "22222222-3333-4444-8555-666666666666", pid: 4242, cwd: "/w/old", online: false } as SessionInfo;

const JOB = { pid: 15736, jobId: "pty-1-15736" };

function deps(sessions: SessionInfo[], findPtyLaunch = async (pid: number | null | undefined) => (pid === PO.pid ? JOB : undefined)) {
  return {
    readSessions: async (all: boolean) => sessions.filter((s) => all || s.online),
    resolveOffline: async () => undefined,
    findPtyLaunch,
  };
}

describe("findPtyLaunchForSession", () => {
  let home: string;
  const savedHome = process.env.HOME;
  const setUp = () => {
    home = mkdtempSync(join(tmpdir(), "pty-session-"));
    testEnv.set("HOME", home);
  };
  beforeEach(setUp);
  const tearDown = () => {
    testEnv.set("HOME", savedHome);
    rmSync(home, { recursive: true, force: true });
  };
  afterEach(tearDown);

  it("a session name or id resolves to its pty job; offline or failing lookups leave it out", () => inTurn({
    "resolves a session name to its pty job": async () => {
      const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO, OFFLINE]));
      expect(result).toEqual({ session: PO, pty: JOB });
    },
    "resolves a sessionId": async () => {
      expect(await findPtyLaunchForSession(PO.sessionId, deps([PO, OFFLINE]))).toEqual({ session: PO, pty: JOB });
    },
    "omits pty for an offline session without looking it up": async () => {
      let looked = false;
      const result = await findPtyLaunchForSession("old-one", deps([PO, OFFLINE], async () => {
        looked = true;
        return JOB;
      }));
      expect(result).toEqual({ session: OFFLINE });
      expect(looked).toBe(false);
    },
    "still returns the session when the pty lookup throws": async () => {
      const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO], async () => {
        throw new Error("pty state unreadable");
      }));
      expect(result).toEqual({ session: PO });
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("an ambiguous or unknown target gives the standard error", () => inTurn({
    "returns the standard ambiguity error for a shared name": async () => {
      const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO, TWIN]));
      expect("error" in result && result.error).toContain('"po-use-code-cli" is ambiguous');
    },
    "returns the standard no-match error for an unknown target": async () => {
      const result = await findPtyLaunchForSession("nope", deps([PO, OFFLINE]));
      expect(result).toEqual({ error: 'No session matches "nope". Try: use-code-cli sessions --all' });
    },
  }, async () => { await tearDown(); await setUp(); }));
});
