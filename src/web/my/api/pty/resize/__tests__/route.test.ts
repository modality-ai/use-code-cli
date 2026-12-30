import { describe, expect, it } from "bun:test";
import { resizeJob, type ResizeDeps } from "../route";
import { named } from "../../../../../../lib/__tests__/named-cases";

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
        reachable: true,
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
  it("resizes the job over its own control socket and echoes the applied size", async () => {
    const d = deps({
      getControlTarget: async (jobId) => {
        expect(jobId).toBe("pty-host-1");
        return { pid: 4242, controlPath: "/tmp/pty-control/pty-host-1.sock", reachable: true };
      },
    });
    const res = await resizeJob(post({ jobId: "pty-host-1", cols: 120, rows: 40 }), d.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, jobId: "pty-host-1", cols: 120, rows: 40 });
    expect(d.calls).toEqual([{ controlPath: "/tmp/pty-control/pty-host-1.sock", cols: 120, rows: 40 }]);
  });

  it("rejects a bad body before touching the job, and names what is wrong", async () => {
    const notAnObject = "request body must be a JSON object";
    const rows: Record<string, [body: string | object, error: string]> = {
      "no jobId": [{ cols: 80, rows: 24 }, "jobId"],
      "not JSON": ["{not json", notAnObject],
      "an array": ["[1,2]", notAnObject],
      null: ["null", notAnObject],
      "a number": ["42", notAnObject],
      "fractional cols": [{ jobId: "j", cols: 80.5, rows: 24 }, "cols"],
      "cols as text": [{ jobId: "j", cols: "80", rows: 24 }, "cols"],
      "fractional rows": [{ jobId: "j", cols: 80, rows: 24.5 }, "rows"],
      "null rows": [{ jobId: "j", cols: 80, rows: null }, "rows"],
      "zero cols": [{ jobId: "j", cols: 0, rows: 24 }, "between"],
      "zero rows": [{ jobId: "j", cols: 80, rows: 0 }, "between"],
      "too many cols": [{ jobId: "j", cols: 1001, rows: 24 }, "between"],
      "too many rows": [{ jobId: "j", cols: 80, rows: 1001 }, "between"],
    };
    for (const [name, [body, error]] of Object.entries(rows)) await named(name, async () => {
      const d = deps();
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      const res = await resizeJob(new Request("http://localhost/my/api/pty/resize", { method: "POST", body: raw }), d.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(error);
      expect(d.calls).toHaveLength(0);
    });
  });

  it("an unknown job is 404; a failed resize keeps the job's status and message", async () => {
    await named("returns 404 when the job has no control target", async () => {
      const d = deps({ getControlTarget: async () => undefined });
      const res = await resizeJob(post({ jobId: "missing", cols: 80, rows: 24 }), d.deps);
      expect(res.status).toBe(404);
      expect((await res.json()).success).toBe(false);
    });
    await named("maps a resize failure from the job to its status code", async () => {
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
});
