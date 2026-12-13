import { describe, expect, it } from "bun:test";
import { ControlTransportError } from "../../../lib/pty";
import { ptyInputCommand } from "../pty-input";

describe("pty-input", () => {
  it("writes to a local job terminal", async () => {
    let written = "";
    const result = await ptyInputCommand.create!({
      getJob: () => ({ proc: { terminal: { write: (data: string) => { written = data; } } } }) as any,
    })({ jobId: "pty-local", data: "y\r" } as any);
    expect(result.success).toBe(true);
    expect(written).toBe("y\r");
  });

  it("sends keystrokes through the control socket for a remote job", async () => {
    let sent = "";
    const result = await ptyInputCommand.create!({
      getJob: () => undefined,
      listJobs: async () => [{ jobId: "pty-remote", controlPath: "/tmp/pty.sock" }] as any,
      sendInput: async (controlPath, data) => {
        expect(controlPath).toBe("/tmp/pty.sock");
        sent = data;
        return true;
      },
    })({ jobId: "pty-remote", data: "q" } as any);
    expect(result.success).toBe(true);
    expect(sent).toBe("q");
  });

  it("routes input to a pty-host-owned job when no local registry entry exists", async () => {
    // The web server owns nothing after the migration; the owner is pty-host.
    const getJobCalls: string[] = [];
    let sent = "";
    const result = await ptyInputCommand.create!({
      getJob: (jobId) => { getJobCalls.push(jobId); return undefined; },
      listJobs: async () => [{
        jobId: "pty-host-7",
        pid: 77,
        log: "/tmp/pty-7.log",
        controlPath: "/tmp/pty-control/pty-host-7.sock",
        owner: "cli",
        live: true,
        status: "running",
        approvable: true,
      }] as any,
      sendInput: async (controlPath, data) => {
        expect(controlPath).toBe("/tmp/pty-control/pty-host-7.sock");
        sent = data;
        return true;
      },
    })({ jobId: "pty-host-7", data: "ls\n" } as any);
    expect(result.success).toBe(true);
    expect(getJobCalls).toEqual(["pty-host-7"]);
    expect(sent).toBe("ls\n");
  });

  it("rejects oversized input before touching a job", async () => {
    const result = await ptyInputCommand.execute({ jobId: "pty-1", data: "x".repeat(65_537) } as any);
    expect(result.success).toBe(false);
    expect(result.data?.statusCode).toBe(413);
  });

  it("maps control transport failures to 504/500 and keeps 404 for a missing control path", async () => {
    const send = (error: ControlTransportError) => ptyInputCommand.create!({
      getJob: () => undefined,
      listJobs: async () => [{ jobId: "pty-remote", controlPath: "/tmp/pty.sock" }] as any,
      sendInput: async () => { throw error; },
    })({ jobId: "pty-remote", data: "q" } as any);

    const timeout = await send(new ControlTransportError(504, "PTY control request timed out"));
    expect(timeout.success).toBe(false);
    expect(timeout.data?.statusCode).toBe(504);
    expect(timeout.message).not.toContain("not found");

    const transport = await send(new ControlTransportError(500, "PTY control socket error"));
    expect(transport.data?.statusCode).toBe(500);
    expect(transport.message).not.toContain("not found");

    const missing = await ptyInputCommand.create!({
      getJob: () => undefined,
      listJobs: async () => [] as any,
    })({ jobId: "pty-remote", data: "q" } as any);
    expect(missing.data?.statusCode).toBe(404);
  });
});
