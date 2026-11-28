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
});
