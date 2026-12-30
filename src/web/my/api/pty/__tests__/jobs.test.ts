import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_LIVE_JOBS,
  backgroundLogPath,
  getJob,
  listJobs,
  liveJobCount,
  registerJob,
  setPtyJobPersistenceEnabled,
  type PtyProc,
} from "../../../../../lib/pty";
import { named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "pty-jobs-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);

beforeAll(() => {
  setPtyJobPersistenceEnabled(false);
});

afterAll(() => {
  setPtyJobPersistenceEnabled(true);
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// Minimal PtyProc stand-in: only pid / exited / exitCode / terminal
// are touched by the jobs registry and its callers.
function mockProc(pid: number, opts: { exitCode?: number | null } = {}) {
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  const proc = {
    pid,
    exited,
    exitCode: opts.exitCode ?? null,
    terminal: {
      write: (data: string) => data,
      close: () => {},
    },
  } as unknown as PtyProc;
  return { proc, resolveExit };
}

describe("registerJob / getJob", () => {
  it("registers the job under pty-<seq>-<pid>, with its background log path", async () => {
    const { proc } = mockProc(4242);
    const jobId = await registerJob(proc, "/tmp/exec.log");
    expect(jobId).toMatch(/^pty-\d+-4242$/);
    expect(getJob(jobId)?.proc).toBe(proc);
    expect(getJob(jobId)?.log).toBe("/tmp/exec.log");
  });

  it("keeps both records when registrations run concurrently", async () => {
    const a = mockProc(8001);
    const b = mockProc(8002);
    const [jobA, jobB] = await Promise.all([registerJob(a.proc), registerJob(b.proc)]);
    const ids = (await listJobs()).map((j) => j.jobId);
    expect(ids).toContain(jobA);
    expect(ids).toContain(jobB);
  });
});

describe("job eviction", () => {
  it("drops a job once its process exits", async () => {
    const { proc, resolveExit } = mockProc(4244);
    const jobId = await registerJob(proc);
    expect(getJob(jobId)).toBeDefined();
    resolveExit(0);
    await proc.exited;
    await flush();
    expect(getJob(jobId)).toBeUndefined();
  });

  it("evicts exited jobs beyond the live cap", async () => {
    // MAX_LIVE_JOBS + margin covers the eviction path without 60 registrations.
    const exited: { jobId: string; proc: PtyProc; resolveExit: (c: number | null) => void }[] = [];
    let firstJobId = "";
    for (let i = 0; i < MAX_LIVE_JOBS + 2; i++) {
      const m = mockProc(5000 + i);
      const jobId = await registerJob(m.proc);
      if (i === 0) firstJobId = jobId;
      exited.push({ jobId, proc: m.proc, resolveExit: m.resolveExit });
    }
    expect(getJob(firstJobId)).toBeDefined();
    for (const m of exited) {
      (m.proc as { exitCode: number | null }).exitCode = 0;
      m.resolveExit(0);
    }
    await Promise.all(exited.map((m) => m.proc.exited));
    const { proc: trigger } = mockProc(6000);
    await registerJob(trigger);
    expect(getJob(firstJobId)).toBeUndefined();
  });
});

describe("backgroundLogPath", () => {
  it("writes a unique log file under the OS tmpdir", () => {
    const a = backgroundLogPath();
    const b = backgroundLogPath();
    expect(a.startsWith(`${tmpdir()}/use-code-cli-exec-`)).toBe(true);
    expect(a.endsWith(".log")).toBe(true);
    expect(a).not.toBe(b); // counter suffix guards against same-ms collisions
  });
});

describe("exit persistence resilience", () => {
  it("does not surface an unhandled error when the state dir is removed before exit", async () => {
    const errors: unknown[] = [];
    const handler = (reason: unknown) => errors.push(reason);
    process.on("unhandledRejection", handler);
    setPtyJobPersistenceEnabled(true);
    try {
      const { proc, resolveExit } = mockProc(9001);
      await registerJob(proc);
      rmSync(testHome, { recursive: true, force: true });
      resolveExit(0);
      await proc.exited;
      // The behavior under test is that a failed journal write during exit is
      // swallowed, not whether the deleted dir gets recreated: wait for the
      // exit handler's async work to settle without asserting on the path.
      await flush();
      await flush();
      expect(errors).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", handler);
      setPtyJobPersistenceEnabled(false);
      mkdirSync(testHome, { recursive: true });
    }
  });
});

describe("liveJobCount", () => {
  it("counts neither exited jobs nor session jobs against the cap", async () => {
    await named("counts only jobs whose process has not exited", async () => {
      const before = liveJobCount();
      const done = mockProc(7002);
      const live1 = mockProc(7001);
      const live2 = mockProc(7003);
      await registerJob(live1.proc);
      await registerJob(done.proc);
      await registerJob(live2.proc);
      done.resolveExit(0);
      await done.proc.exited;
      await flush();
      expect(liveJobCount() - before).toBe(2);
    });
    await named("does not count live session jobs against the cap", async () => {
      const before = liveJobCount();
      const session = mockProc(7004);
      const regular = mockProc(7005);
      await registerJob(session.proc, undefined, { kind: "session" });
      await registerJob(regular.proc);
      expect(liveJobCount() - before).toBe(1);
    });
  });
});
