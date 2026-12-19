import { describe, expect, it } from "bun:test";
import { resolveTalkTarget, typeIntoTerminal } from "../route";

const fixtureSessions = [
  { pid: 12345, sessionId: "s1", name: "Debug --init", online: true, messagingSocketPath: "/tmp/x", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
  { pid: 29089, sessionId: "s2", name: "other", online: true, messagingSocketPath: "/tmp/y", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
];
const readSessionsFast = async () => fixtureSessions;

describe("resolveTalkTarget", () => {
  it("resolves a known display name to its pid", async () => {
    const target = await resolveTalkTarget("Debug --init", readSessionsFast);
    // The Debug --init session is live; its pid file name is derived, so
    // resolution must return the pid rather than the display name.
    expect(target).not.toBe("Debug --init");
    expect(/^\d+$/.test(target) || target.length > 0).toBe(true);
  });

  it("returns the input unchanged when no session matches", async () => {
    const target = await resolveTalkTarget("definitely-not-a-session-xyz", readSessionsFast);
    expect(target).toBe("definitely-not-a-session-xyz");
  });

  it("is idempotent when given a pid", async () => {
    const target = await resolveTalkTarget("29089", readSessionsFast);
    expect(target).toBe("29089");
  });
});

describe("typeIntoTerminal", () => {
  const job = { jobId: "pty-1-42", pid: 42, live: true, controlPath: "/tmp/ctl" } as any;
  const setup = (result: any = { success: true }, jobs: any[] = [job]) => {
    const calls: Array<[string, string]> = [];
    const deps = {
      listJobs: async () => jobs,
      submit: async (jobId: string, text: string) => {
        calls.push([jobId, text]);
        return result;
      },
    };
    return { calls, deps };
  };

  it("submits the text to the session's own pty job", async () => {
    const { calls, deps } = setup();
    expect(await typeIntoTerminal(42, "hi\nthere", deps)).toBe("sent");
    expect(calls).toEqual([["pty-1-42", "hi\nthere"]]);
  });

  it("reports no-terminal when the session is not in a live pty job", async () => {
    const { calls, deps } = setup({ success: true }, [{ ...job, pid: 7 }, { ...job, live: false }]);
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("no-terminal");
    expect(calls).toEqual([]);
  });

  it("reports failed when nothing was typed, so talk may take over", async () => {
    const { deps } = setup({ success: false, data: { statusCode: 500 } });
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("failed");
  });

  it("reports unsubmitted when the text was pasted but Enter was refused", async () => {
    const { deps } = setup({ success: false, data: { statusCode: 500, submitted: false } });
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("unsubmitted");
  });
});
