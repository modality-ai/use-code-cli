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

  it("falls back to listJobs and polling for remote jobs", async () => {
    const sleeps: number[] = [];
    const signals: string[] = [];
    let polls = 0;
    const result = await stopJob("pty-remote", {
      localProc: () => undefined,
      listJobs: async () => [{ jobId: "pty-remote", pid: 99, startedAt: 0, live: true, status: "running", approvable: false }],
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
