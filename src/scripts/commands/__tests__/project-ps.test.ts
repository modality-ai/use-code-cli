import { describe, expect, it } from "bun:test";
import { projectPsCommand } from "../project-ps";

function fakeJob(jobId: string, live: boolean) {
  return { jobId, pid: 4242, live, status: live ? "running" : "exited" } as any;
}

describe("project-ps", () => {
  it("lists jobs by default", async () => {
    const result = await projectPsCommand.create({
      listJobs: async () => [fakeJob("pty-1-4242", true)],
    })({} as any);
    expect(result.success).toBe(true);
    expect(result.message).toContain("pty-1-4242");
  });

  it("requires a job id for --stop", async () => {
    const result = await projectPsCommand.create({})({ stop: true } as any);
    expect(result.success).toBe(false);
    expect(result.message).toBe("jobId required for --stop");
    expect(result.data?.statusCode).toBe(400);
  });

  it("stops a live job with SIGTERM", async () => {
    let alive = true;
    const signals: Array<NodeJS.Signals | 0> = [];
    const result = await projectPsCommand.create({
      listJobs: async () => [fakeJob("pty-1-4242", true)],
      kill: (pid, signal) => {
        expect(pid).toBe(4242);
        signals.push(signal);
        if (signal === "SIGTERM") alive = false;
        if (signal === 0 && !alive) throw new Error("gone");
      },
      sleep: () => {},
    })({ target: "pty-1-4242", stop: true } as any);
    expect(result.success).toBe(true);
    expect(result.message).toBe("Stopped job pty-1-4242 (pid 4242).");
    expect(signals).toContain("SIGCONT");
    expect(signals).toContain("SIGTERM");
    expect(signals).not.toContain("SIGKILL");
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const signals: Array<NodeJS.Signals | 0> = [];
    const result = await projectPsCommand.create({
      listJobs: async () => [fakeJob("pty-1-4242", true)],
      kill: (_pid, signal) => { signals.push(signal); },
      sleep: () => {},
    })({ target: "pty-1-4242", stop: true } as any);
    expect(result.success).toBe(true);
    expect(signals).toContain("SIGKILL");
  });

  it("reports unknown and already-exited jobs", async () => {
    const missing = await projectPsCommand.create({
      listJobs: async () => [],
    })({ target: "pty-999999-999", stop: true } as any);
    expect(missing.success).toBe(false);
    expect(missing.data?.statusCode).toBe(404);

    const exited = await projectPsCommand.create({
      listJobs: async () => [fakeJob("pty-1-4242", false)],
    })({ target: "pty-1-4242", stop: true } as any);
    expect(exited.success).toBe(false);
    expect(exited.data?.statusCode).toBe(409);
  });
});
