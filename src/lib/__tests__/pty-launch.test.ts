import { describe, expect, it } from "bun:test";
import { findPtyJob, findPtyLaunch, isPtyLaunched, matchPtyJob } from "../pty-launch";

// The pty job runs `bash -lic <command>`, so the recorded pid is the shell and
// the Claude process is a descendant, not the job pid itself.
const SHELL = 1000;
const CLAUDE = 1001;

const parents: Record<number, number> = { [CLAUDE]: SHELL, [SHELL]: 900 };
const parentOf = (pid: number) => parents[pid];
const alive = () => true;

describe("matchPtyJob", () => {
  it("matches when the session pid is a pty job pid", () => {
    expect(matchPtyJob(SHELL, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(true);
  });

  it("matches a descendant of a pty job (claude child of the pty shell)", () => {
    expect(matchPtyJob(CLAUDE, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(true);
  });

  it("does not match an unrelated process", () => {
    expect(matchPtyJob(5000, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(false);
  });

  it("does not match an empty job list", () => {
    expect(matchPtyJob(CLAUDE, [], { parentPid: parentOf, isAlive: alive })).toBe(false);
  });

  it("ignores a stale (dead) job record", () => {
    expect(matchPtyJob(CLAUDE, [{ pid: SHELL }], { parentPid: parentOf, isAlive: () => false })).toBe(false);
  });

  it("rejects an invalid pid and tolerates a missing parent", () => {
    expect(matchPtyJob(0, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toBe(false);
    expect(matchPtyJob(7000, [{ pid: SHELL }], { isAlive: alive })).toBe(false);
  });

  it("stops on a parent cycle", () => {
    const cyclic = (pid: number) => (pid === 1 ? 2 : 1);
    expect(matchPtyJob(1, [{ pid: SHELL }], { parentPid: cyclic, isAlive: alive })).toBe(false);
  });

  it("caps the ancestor walk at MAX_ANCESTOR_DEPTH", () => {
    // A chain one hop too long: the job pid sits 10 levels above the session,
    // beyond the 8-level cap, so the walk stops before reaching it.
    const deep = (pid: number) => (pid > 1 ? pid - 1 : undefined);
    expect(matchPtyJob(10, [{ pid: 1 }], { parentPid: deep, isAlive: alive })).toBe(false);
    // The same chain within the cap still matches.
    expect(matchPtyJob(5, [{ pid: 1 }], { parentPid: deep, isAlive: alive })).toBe(true);
  });
});

describe("findPtyJob", () => {
  it("reports the matched job's pid and job id", () => {
    expect(
      findPtyJob(CLAUDE, [{ pid: SHELL, jobId: "pty-1-1000" }], { parentPid: parentOf, isAlive: alive }),
    ).toEqual({ pid: SHELL, jobId: "pty-1-1000" });
  });

  it("omits the job id when the record has none", () => {
    expect(findPtyJob(SHELL, [{ pid: SHELL }], { parentPid: parentOf, isAlive: alive })).toEqual({
      pid: SHELL,
    });
  });

  it("returns undefined for an unrelated or stale process", () => {
    const jobs = [{ pid: SHELL, jobId: "pty-1-1000" }];
    expect(findPtyJob(5000, jobs, { parentPid: parentOf, isAlive: alive })).toBeUndefined();
    expect(findPtyJob(CLAUDE, jobs, { parentPid: parentOf, isAlive: () => false })).toBeUndefined();
  });
});

describe("isPtyLaunched", () => {
  const deps = {
    parentPid: parentOf,
    isAlive: alive,
    listJobs: async () => [{ pid: SHELL }],
  };

  it("reads the job list and matches", async () => {
    expect(await isPtyLaunched(CLAUDE, deps)).toBe(true);
    expect(await isPtyLaunched(5000, deps)).toBe(false);
  });

  it("returns false for a missing pid without reading jobs", async () => {
    let calls = 0;
    const listJobs = async () => {
      calls++;
      return [{ pid: SHELL }];
    };
    expect(await isPtyLaunched(null, { ...deps, listJobs })).toBe(false);
    expect(await isPtyLaunched(undefined, { ...deps, listJobs })).toBe(false);
    expect(calls).toBe(0);
  });

  it("swallows a job-list failure", async () => {
    const listJobs = async (): Promise<any[]> => {
      throw new Error("pty state unreadable");
    };
    expect(await isPtyLaunched(CLAUDE, { ...deps, listJobs })).toBe(false);
    expect(await findPtyLaunch(CLAUDE, { ...deps, listJobs })).toBeUndefined();
  });
});
