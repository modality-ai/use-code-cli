import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "../../lib/pty";
import { finalScreenPath } from "../../lib/pty-final-frame";
import { scopedEnv } from "../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/**
 * A pty host in THIS process: the entry script's top-level body, run against
 * this process's argv. Spawning `bun pty-host.ts` per test costs a full
 * interpreter start (~35ms) plus a second copy of lib/pty, and that cost is
 * what made this file slow. One host per test still holds: the script reads
 * argv once at module load, and each test gets its own fresh module instance
 * (separate job table, socket, journal).
 */
async function runHost(home: string, args: string[]): Promise<void> {
  const savedArgv = process.argv;
  process.argv = [process.argv[0]!, join(import.meta.dir, "../pty-host.ts"), ...args];
  // HOME stays set until afterEach: the exit journal write is batched on a
  // timer that fires after the host is done.
  testEnv.set("HOME", home);
  try {
    await import(`../pty-host.ts?host=${crypto.randomUUID()}`);
  } finally {
    process.argv = savedArgv;
  }
}

function mkHome(): string {
  return mkdtempSync(join(tmpdir(), "pty-host-"));
}

describe("pty host", () => {
  const realHome = process.env.HOME;
  afterEach(() => {
    if (realHome === undefined) testEnv.unset("HOME");
    else testEnv.set("HOME", realHome);
  });

  it("starts a detached PTY, writes the log, and persists the job", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "run.log");
    const resultPath = join(home, "result.json");
    await runHost(home, [logPath, home, "printf host-ready", resultPath]);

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
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("writes multi-chunk output in order after the header", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "multi.log");
    const resultPath = join(home, "multi-result.json");
    await runHost(home, [logPath, home, "printf chunk-one; printf chunk-two", resultPath]);

    let started: { jobId: string; pid: number } | undefined;
    for (let i = 0; i < 100 && !started; i++) {
      try { started = JSON.parse(readFileSync(resultPath, "utf8")); } catch {}
      if (!started) await Bun.sleep(20);
    }
    expect(started?.jobId).toContain("pty-");

    const log = readFileSync(logPath, "utf8");
    const body = log.split("---\n")[1] ?? "";
    expect(body).toContain("chunk-one");
    expect(body.indexOf("chunk-two")).toBeGreaterThan(body.indexOf("chunk-one"));
    expect(body).toContain("chunk-onechunk-two");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--watch-screen materializes the buffer and writes the final-frame sidecar before exit", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "watch.log");
    const resultPath = join(home, "watch-result.json");
    await runHost(home, [logPath, home, "printf fast-exit-frame", resultPath, "", "--watch-screen"]);

    // The host awaits job finalization before it finishes, so the sidecar
    // exists as soon as the host is done.
    const sidecarPath = finalScreenPath(logPath);
    expect(existsSync(sidecarPath)).toBe(true);
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
    expect(sidecar.screen).toContain("fast-exit-frame");
    expect(typeof sidecar.at).toBe("number");
    expect(sidecar.exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("without --watch-screen leaves no final-frame sidecar", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "nowatch.log");
    const resultPath = join(home, "nowatch-result.json");
    await runHost(home, [logPath, home, "printf no-watch", resultPath]);
    expect(existsSync(finalScreenPath(logPath))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("survives the parent process exiting (restart survival)", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "survive.log");
    const resultPath = join(home, "survive-result.json");
    // Spawn the host detached exactly like project-run does, then let the
    // "server" (this spawner) go away while the job keeps running.
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../pty-host.ts"), logPath, home, "sleep 0.05; printf survived", resultPath, "", "--watch-screen"],
      {
        cwd: home,
        env: { ...cleanEnv(), HOME: home },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      },
    );
    let started: { jobId: string; pid: number } | undefined;
    for (let i = 0; i < 100 && !started; i++) {
      try { started = JSON.parse(readFileSync(resultPath, "utf8")); } catch {}
      if (!started) await Bun.sleep(20);
    }
    expect(started?.jobId).toContain("pty-");
    // The host owns its own session/process group; this process is not it.
    expect(started!.pid).not.toBe(process.pid);

    // Wait for the host to finish on its own, then confirm the exit landed.
    await child.exited;
    const journal = readFileSync(join(home, ".use-code-cli", "pty-jobs.journal.ndjson"), "utf8");
    expect(journal).toContain(started!.jobId);
    const sidecar = JSON.parse(readFileSync(finalScreenPath(logPath), "utf8"));
    expect(sidecar.screen).toContain("survived");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("records the journal exit code before the host exits", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "exitcode.log");
    const resultPath = join(home, "exitcode-result.json");
    await runHost(home, [logPath, home, "exit 7", resultPath]);
    // The exit is persisted by a batched writer; wait for the record instead
    // of assuming it already landed.
    const journalPath = join(home, ".use-code-cli", "pty-jobs.journal.ndjson");
    const readRecords = (): Map<string, any> => {
      const records = new Map<string, any>();
      let journal = "";
      try { journal = readFileSync(journalPath, "utf8"); } catch { return records; }
      for (const line of journal.split("\n").filter((line) => line.trim() !== "")) {
        const event = JSON.parse(line);
        if (event.op === "upsert") records.set(event.record.jobId, event.record);
        if (event.op === "snapshot") for (const record of event.records) records.set(record.jobId, record);
      }
      return records;
    };
    const deadline = Date.now() + 5_000;
    let finished = [...readRecords().values()].filter((record) => record.command === "exit 7");
    while (Date.now() < deadline && finished[0]?.exitCode === undefined) {
      await Bun.sleep(10);
      finished = [...readRecords().values()].filter((record) => record.command === "exit 7");
    }
    expect(finished.length).toBeGreaterThan(0);
    expect(finished[0].exitCode).toBe(7);
    expect(typeof finished[0].finishedAt).toBe("number");
    expect(finished[0].owner).toBe("cli");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a control 'stop' terminates the job and journals its exit code", async () => {
    const home = mkHome();
    try {
    const logPath = join(home, "stop.log");
    const resultPath = join(home, "stop-result.json");
    const host = runHost(home, [logPath, home, "sleep 30", resultPath]);
    let started: { jobId: string; pid: number } | undefined;
    for (let i = 0; i < 100 && !started; i++) {
      try { started = JSON.parse(readFileSync(resultPath, "utf8")); } catch {}
      if (!started) await Bun.sleep(1);
    }
    expect(started?.jobId).toContain("pty-");
    const controlPath = join(home, ".use-code-cli", "pty-control", `${started!.jobId}.sock`);
    // Wait for the control socket to exist, with a deadline and a clear failure.
    const socketDeadline = Date.now() + 5_000;
    while (Date.now() < socketDeadline && !existsSync(controlPath)) await Bun.sleep(2);
    expect(existsSync(controlPath), `control socket ${controlPath} never appeared`).toBe(true);

    const { stopJobViaControl } = await import("../../lib/pty");
    const stopped = await stopJobViaControl(controlPath);
    expect(stopped).toEqual({ ok: true });

    // Wait on the CONDITION (exit recorded in the journal), not a fixed delay:
    // the host persists the exit asynchronously after the PTY dies.
    const journalPath = join(home, ".use-code-cli", "pty-jobs.journal.ndjson");
    const readRecord = (): any => {
      let journal = "";
      try { journal = readFileSync(journalPath, "utf8"); } catch { return undefined; }
      const records = new Map<string, any>();
      for (const line of journal.split("\n").filter((line) => line.trim() !== "")) {
        const event = JSON.parse(line);
        if (event.op === "upsert") records.set(event.record.jobId, event.record);
        if (event.op === "snapshot") for (const record of event.records) records.set(record.jobId, record);
      }
      return records.get(started!.jobId);
    };
    const deadline = Date.now() + 10_000;
    let record = readRecord();
    while (Date.now() < deadline && (typeof record?.finishedAt !== "number" || record.exitCode === undefined)) {
      await Bun.sleep(2);
      record = readRecord();
    }
    // A clear failure instead of a bare timeout: say what never happened.
    expect(
      typeof record?.finishedAt === "number" && record.exitCode !== undefined,
      `journal never recorded the exit for ${started!.jobId} within 10s (last record: ${JSON.stringify(record)})`,
    ).toBe(true);
    // The host itself must be done too -- the job really terminated.
    const code = await Promise.race([host, Bun.sleep(10_000).then(() => "timeout" as const)]);
    expect(code, "the pty host did not finish within 10s of a successful stop").not.toBe("timeout");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
