import { describe, expect, it } from "bun:test";
import { stopJob } from "../pty";

describe("stopJob", () => {
  it("reports a kill failure", async () => {
    const result = await stopJob("pty-1-4242", {
      listJobs: async () => [{ jobId: "pty-1-4242", pid: 4242, live: true }] as any,
      kill: () => { throw new Error("EPERM"); },
      sleep: () => {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("error");
    expect(result.message).toBe("Could not stop pty-1-4242 (pid 4242): EPERM");
  });

  it("stops a local live job without listing jobs", async () => {
    const sleeps: number[] = [];
    const signals: string[] = [];
    const proc = { pid: 4242, exitCode: null, exited: Promise.resolve(0) };
    const result = await stopJob("pty-1-4242", {
      localProc: () => proc,
      kill: (_pid, signal) => { signals.push(String(signal)); },
      sleep: (ms) => { sleeps.push(ms); },
    });
    expect(result).toEqual({ ok: true, jobId: "pty-1-4242", pid: 4242 });
    expect(signals).toEqual(["SIGCONT", "SIGTERM"]);
    expect(sleeps).toEqual([500]);
  });

  it("returns immediately for an already exited local job", async () => {
    const listJobs = async () => { throw new Error("listJobs should not run"); };
    const sleeps: number[] = [];
    const signals: string[] = [];
    const proc = { pid: 4242, exitCode: 0, exited: Promise.resolve(0) };
    const result = await stopJob("pty-1-4242", {
      localProc: () => proc,
      listJobs,
      kill: (_pid, signal) => { signals.push(String(signal)); },
      sleep: (ms) => { sleeps.push(ms); },
    });
    expect(result).toEqual({ ok: false, reason: "exited", message: "Job pty-1-4242 is already exited." });
    expect(signals).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it("asks the owning host to stop over its control socket", async () => {
    const signals: string[] = [];
    let stoppedPath: string | undefined;
    const result = await stopJob("pty-host-1", {
      localProc: () => undefined,
      listJobs: async () => [{
        jobId: "pty-host-1",
        pid: 99,
        startedAt: 0,
        live: true,
        status: "running",
        reachable: true,
        controlPath: "/tmp/pty-control/pty-host-1.sock",
      }] as any,
      exists: () => true,
      stopViaControl: async (controlPath) => { stoppedPath = controlPath; return { ok: true }; },
      kill: (_pid, signal) => { signals.push(String(signal)); },
      sleep: () => {},
    });
    expect(result).toEqual({ ok: true, jobId: "pty-host-1", pid: 99 });
    expect(stoppedPath).toBe("/tmp/pty-control/pty-host-1.sock");
    // No pid kill when the owner handled it.
    expect(signals).toEqual([]);
  });

  it("falls back to the pid path when the control stop is unreachable", async () => {
    const signals: string[] = [];
    let polls = 0;
    const result = await stopJob("pty-host-2", {
      localProc: () => undefined,
      listJobs: async () => [{
        jobId: "pty-host-2",
        pid: 98,
        startedAt: 0,
        live: true,
        status: "running",
        reachable: true,
        controlPath: "/tmp/pty-control/pty-host-2.sock",
      }] as any,
      exists: () => true,
      stopViaControl: async () => null,
      kill: (_pid, signal) => {
        signals.push(String(signal));
        if (signal === 0) {
          polls++;
          if (polls < 2) return;
          throw new Error("ESRCH");
        }
      },
      sleep: () => {},
    });
    expect(result).toEqual({ ok: true, jobId: "pty-host-2", pid: 98 });
    expect(signals).toContain("SIGTERM");
  });

  it("signals only the named job among several, and nothing for an unknown one", async () => {
    const signalled: number[] = [];
    const deps = {
      localProc: () => undefined,
      listJobs: async () => [101, 102, 103].map((pid) => ({ jobId: `pty-${pid}`, pid, startedAt: 0, live: true, status: "running", reachable: false })),
      kill: (pid: number, signal: NodeJS.Signals | 0) => {
        signalled.push(pid);
        if (signal === 0) throw new Error("ESRCH");
      },
      sleep: () => {},
    };
    expect(await stopJob("pty-102", deps)).toEqual({ ok: true, jobId: "pty-102", pid: 102 });
    expect(new Set(signalled)).toEqual(new Set([102]));
    signalled.length = 0;
    expect(await stopJob("pty-10", deps)).toMatchObject({ ok: false, reason: "not-found" });
    expect(signalled).toEqual([]);
  });

  it("falls back to listJobs and polling for remote jobs", async () => {
    const sleeps: number[] = [];
    const signals: string[] = [];
    let polls = 0;
    const result = await stopJob("pty-remote", {
      localProc: () => undefined,
      listJobs: async () => [{ jobId: "pty-remote", pid: 99, startedAt: 0, live: true, status: "running", reachable: false }],
      kill: (_pid, signal) => {
        signals.push(String(signal));
        if (signal === 0) {
          polls++;
          if (polls < 3) return;
          throw new Error("ESRCH");
        }
      },
      sleep: (ms) => { sleeps.push(ms); },
    });
    expect(result).toEqual({ ok: true, jobId: "pty-remote", pid: 99 });
    expect(signals).toContain("SIGCONT");
    expect(signals).toContain("SIGTERM");
    expect(sleeps).toEqual([50, 50]);
  });
});
