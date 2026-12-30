import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerJob, type PtyProc } from "../../../lib/pty";
import { logCommand } from "../log";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const dirs: string[] = [];

// The persisted PTY job registry lives under HOME; give this file its own so
// records left by other test files cannot shadow the jobs registered here.
const testHome = await mkdtemp(join(tmpdir(), "log-cmd-home-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);

afterAll(async () => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  await rm(testHome, { recursive: true, force: true });
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "log-cmd-"));
  dirs.push(dir);
  return dir;
}

function job(): PtyProc {
  return {
    pid: process.pid,
    exited: new Promise<number | null>(() => {}),
    exitCode: null,
  } as unknown as PtyProc;
}

function run(target: string) {
  return (logCommand.execute as any)({ target });
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("log command", () => {
  it("says what is missing: the target, the job, or its log file", async () => {
    await named("requires a target", async () => {
      const result = await run("   ");
      expect(result).toMatchObject({ success: false, message: "target required" });
    });
    await named("rejects an unknown job id", async () => {
      const result = await run("no-such-job");
      expect(result).toMatchObject({ success: false, message: "Unknown job: no-such-job" });
    });
    await named("reports when the job's log file is gone", async () => {
      const dir = await makeDir();
      const jobId = await registerJob(job(), join(dir, "missing.log"));

      const result = await run(jobId);
      expect(result).toMatchObject({ success: false, message: `No log available for ${jobId}` });
    });
  });

  it("reads an existing log file path", async () => {
    const dir = await makeDir();
    const path = join(dir, "job.log");
    await writeFile(path, "hello log\n");

    const result = await run(path);
    expect(result.success).toBe(true);
    expect(result.message).toBe("hello log\n");
    expect(result.data).toMatchObject({ path, content: "hello log\n" });
  });

  it("resolves a registered job id to its log", async () => {
    const dir = await makeDir();
    const path = join(dir, "job-42.log");
    await writeFile(path, "from job\n");
    const jobId = await registerJob(job(), path);

    const result = await run(jobId);
    expect(result.success).toBe(true);
    expect(result.message).toBe("from job\n");
    expect(result.data).toMatchObject({ jobId, path });
  });
});
