import { describe, expect, it, spyOn } from "bun:test";
import { listSessionJobs, type SessionJobsDeps } from "../route";

const CWD = "/repo/use-code-cli";

function deps(overrides: Partial<SessionJobsDeps> = {}): SessionJobsDeps {
  return {
    resolveProject: (async (target?: string) =>
      target === "use-code-cli" || target === CWD
        ? { ok: true, proj: { cwd: CWD, dir: "-repo-use-code-cli" } }
        : { ok: false, message: `project not found: ${target}` }) as unknown as SessionJobsDeps["resolveProject"],
    listJobs: async () => [
      { jobId: "pty-1-10", cwd: CWD, kind: "session", startedAt: 10, live: false },
      { jobId: "pty-1-30", cwd: CWD, kind: "session-resume", startedAt: 30, live: true },
      { jobId: "pty-1-20", cwd: CWD, kind: "session", startedAt: 20, live: true },
      { jobId: "pty-1-40", cwd: CWD, startedAt: 40, live: true },
      { jobId: "pty-1-50", cwd: "/repo/other", kind: "session", startedAt: 50, live: true },
    ],
    ...overrides,
  };
}

const get = (query: string, d = deps()) => listSessionJobs(new Request("http://x/my/api/session/jobs" + query), d);

describe("GET /my/api/session/jobs", () => {
  it("lists only this project's agent-session jobs, newest first", async () => {
    const res = await get("?project=use-code-cli");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      success: true,
      jobs: [
        { jobId: "pty-1-30", startedAt: 30, live: true },
        { jobId: "pty-1-20", startedAt: 20, live: true },
        { jobId: "pty-1-10", startedAt: 10, live: false },
      ],
    });
  });

  it("rejects a missing project with 400 and an unknown one with 404", async () => {
    expect((await get("")).status).toBe(400);
    const res = await get("?project=nope");
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("project not found: nope");
  });

  it("answers a failed job read with a JSON 500", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const res = await get("?project=use-code-cli", deps({ listJobs: async () => { throw new Error("disk"); } }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "failed to list session jobs" });
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});
