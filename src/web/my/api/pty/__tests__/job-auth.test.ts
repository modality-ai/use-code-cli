import { afterAll, describe, expect, it } from "bun:test";
import { createApp } from "../../../../../runner/server";
import { issueSession, SESSION_COOKIE } from "../../../../../lib/web/auth";
import {
  getControlTarget,
  getJob,
  registerJob,
  setPtyJobPersistenceEnabled,
  type PtyProc,
} from "../../../../../lib/pty";

// registerJob starts a real control socket per job, so each test must stop its
// jobs. Persistence is off: these jobs must never reach the real state dir.
setPtyJobPersistenceEnabled(false);
const registered: string[] = [];

afterAll(() => {
  setPtyJobPersistenceEnabled(true);
  for (const jobId of registered) {
    getJob(jobId)?.control?.server.close();
  }
});

const app = createApp();
const cookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;

function mockProc(pid: number): PtyProc {
  return {
    pid,
    exited: new Promise<number | null>(() => {}),
    exitCode: null,
    terminal: { write: () => {}, close: () => {} },
  } as unknown as PtyProc;
}

const resize = (jobId: string, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request("http://localhost/my/api/pty/resize", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jobId, cols: 80, rows: 24 }),
    }),
  );

const stream = (jobId: string, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`http://localhost/my/api/pty/stream?jobId=${jobId}`, { headers }),
  );

const input = (jobId: string, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request("http://localhost/my/api/pty/input", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jobId, data: "x" }),
    }),
  );

/**
 * The /my/* middleware is the authorization boundary for PTY job access: every
 * job route sits under it, so an unauthenticated caller cannot reach any job,
 * and a cross-site caller cannot drive one. There is no finer per-job model
 * (see the report), so these tests pin the boundary that actually exists.
 */
describe("PTY job routes are gated by the /my/* middleware", () => {
  it("rejects every job route without a session cookie", async () => {
    const jobId = await registerJob(mockProc(41001));
    registered.push(jobId);
    for (const call of [resize(jobId), stream(jobId), input(jobId)]) {
      const res = await call;
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe("unauthorized");
    }
  });

  it("rejects a cross-origin POST before it reaches the job", async () => {
    const jobId = await registerJob(mockProc(41002));
    registered.push(jobId);
    for (const res of [
      await resize(jobId, { Cookie: cookie, Origin: "https://evil.example" }),
      await input(jobId, { Cookie: cookie, Origin: "https://evil.example" }),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).success).toBe(false);
    }
  });

  it("admits an authenticated same-origin caller", async () => {
    const jobId = await registerJob(mockProc(41003));
    registered.push(jobId);
    // The job exists and has a control socket, so the route must not 401/403.
    expect(await getControlTarget(jobId)).toBeDefined();
    const res = await resize(jobId, { Cookie: cookie, Origin: "http://localhost" });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });
});
