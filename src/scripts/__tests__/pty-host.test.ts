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
    const journal = readFileSync(join(home, ".use-code-cli", "pty-jobs.journal.ndjson"), "utf8");
    const jobIds: string[] = [];
    for (const line of journal.split("\n").filter((line) => line.trim() !== "")) {
      const event = JSON.parse(line);
      if (event.op === "upsert") jobIds.push(event.record.jobId);
      if (event.op === "snapshot") jobIds.push(...event.records.map((record: { jobId: string }) => record.jobId));
    }
    expect(jobIds).toContain(started!.jobId);

    await child.exited;
  });

  it("writes multi-chunk output in order after the header", async () => {
    const logPath = join(home, "multi.log");
    const resultPath = join(home, "multi-result.json");
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../pty-host.ts"), logPath, home, "printf chunk-one; printf chunk-two", resultPath],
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

    await child.exited;
    const log = readFileSync(logPath, "utf8");
    const body = log.split("---\n")[1] ?? "";
    expect(body).toContain("chunk-one");
    expect(body.indexOf("chunk-two")).toBeGreaterThan(body.indexOf("chunk-one"));
    expect(body).toContain("chunk-onechunk-two");
  });
});
