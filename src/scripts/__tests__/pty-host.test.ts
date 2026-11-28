import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "../../lib/pty";

const home = mkdtempSync(join(tmpdir(), "pty-host-"));

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("pty host", () => {
  it("starts a detached PTY, writes the log, and persists the job", async () => {
    const logPath = join(home, "run.log");
    const resultPath = join(home, "result.json");
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../pty-host.ts"), logPath, home, "printf host-ready", resultPath],
      {
        cwd: home,
        env: { ...cleanEnv(), HOME: home },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );

    let started: { jobId: string; pid: number } | undefined;
    for (let i = 0; i < 100 && !started; i++) {
      try { started = JSON.parse(readFileSync(resultPath, "utf8")); } catch {}
      if (!started) await Bun.sleep(20);
    }
    expect(started?.jobId).toContain("pty-");
    expect(typeof started?.pid).toBe("number");

    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("Command: printf host-ready");
    expect(log).toContain("host-ready");
    const records = JSON.parse(readFileSync(join(home, ".use-code-cli", "pty-jobs.json"), "utf8"));
    expect(records.map((record: { jobId: string }) => record.jobId)).toContain(started!.jobId);

    await child.exited;
  });
});
