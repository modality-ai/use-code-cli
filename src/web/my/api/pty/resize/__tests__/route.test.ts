import { describe, expect, it } from "bun:test";
import { resizeJob, type ResizeDeps } from "../route";

const CONTROL_PATH = "/tmp/pty-control/pty-1-1.sock";

const post = (body: unknown) =>
  new Request("http://localhost/my/api/pty/resize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function deps(over: Partial<ResizeDeps> = {}) {
  const calls: { controlPath: string; cols: number; rows: number }[] = [];
  return {
    calls,
    deps: {
      getControlTarget: async () => ({
        pid: 42,
        controlPath: CONTROL_PATH,
        approvable: true,
      }),
      resizeJobTerminal: async (controlPath, cols, rows) => {
        calls.push({ controlPath, cols, rows });
        return { ok: true, statusCode: 200 };
      },
      ...over,
    } as ResizeDeps,
  };
}

describe("POST /my/api/pty/resize", () => {
  it("resizes the resolved job and echoes the applied size", async () => {
    const d = deps();
    const res = await resizeJob(post({ jobId: "pty-1-1", cols: 120, rows: 40 }), d.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      jobId: "pty-1-1",
      cols: 120,
      rows: 40,
    });
    expect(d.calls).toEqual([{ controlPath: CONTROL_PATH, cols: 120, rows: 40 }]);
  });

  it("rejects a missing jobId", async () => {
    const d = deps();
    const res = await resizeJob(post({ cols: 80, rows: 24 }), d.deps);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("jobId");
    expect(d.calls).toHaveLength(0);
  });

  it("rejects a malformed or non-object body instead of reporting a missing jobId", async () => {
    for (const raw of ["{not json", "[1,2]", "null", "42"]) {
      const d = deps();
      const res = await resizeJob(
        new Request("http://localhost/my/api/pty/resize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: raw,
        }),
        d.deps,
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("request body must be a JSON object");
      expect(d.calls).toHaveLength(0);
    }
  });

  it("names the offending field when a dimension is not an integer", async () => {
    for (const [field, value, other] of [
      ["cols", 80.5, 24],
      ["cols", "80", 24],
      ["rows", 24.5, 80],
      ["rows", null, 80],
    ] as const) {
      const body =
        field === "cols"
          ? { jobId: "pty-1-1", cols: value, rows: other }
          : { jobId: "pty-1-1", cols: other, rows: value };
      const d = deps();
      const res = await resizeJob(post(body), d.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(field);
      expect(d.calls).toHaveLength(0);
    }
  });

  it("rejects out-of-range dimensions before touching the job", async () => {
    for (const body of [
      { jobId: "j", cols: 0, rows: 24 },
      { jobId: "j", cols: 80, rows: 0 },
      { jobId: "j", cols: 1001, rows: 24 },
      { jobId: "j", cols: 80, rows: 1001 },
    ]) {
      const d = deps();
      const res = await resizeJob(post(body), d.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("between");
      expect(d.calls).toHaveLength(0);
    }
  });

  it("resizes a job owned by a detached host over its control socket", async () => {
    const d = deps({
      getControlTarget: async (jobId) => {
        expect(jobId).toBe("pty-host-1");
        return { pid: 4242, controlPath: "/tmp/pty-control/pty-host-1.sock", approvable: true };
      },
    });
    const res = await resizeJob(post({ jobId: "pty-host-1", cols: 100, rows: 30 }), d.deps);
    expect(res.status).toBe(200);
    expect(d.calls).toEqual([{ controlPath: "/tmp/pty-control/pty-host-1.sock", cols: 100, rows: 30 }]);
  });

  it("returns 404 when the job has no control target", async () => {
    const d = deps({ getControlTarget: async () => undefined });
    const res = await resizeJob(post({ jobId: "missing", cols: 80, rows: 24 }), d.deps);
    expect(res.status).toBe(404);
    expect((await res.json()).success).toBe(false);
  });

  it("maps a resize failure from the job to its status code", async () => {
    for (const [statusCode, message] of [
      [501, "runtime cannot resize this PTY"],
      [500, "PTY resize failed"],
    ] as const) {
      const d = deps({
        resizeJobTerminal: async () => ({ ok: false, statusCode, message }),
      });
      const res = await resizeJob(post({ jobId: "j", cols: 80, rows: 24 }), d.deps);
      expect(res.status).toBe(statusCode);
      expect((await res.json()).error).toBe(message);
    }
  });
});
