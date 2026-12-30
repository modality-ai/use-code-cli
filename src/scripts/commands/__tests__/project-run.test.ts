import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PtyProc } from "../../../lib/pty";
import { MAX_LIVE_JOBS, setPtyJobPersistenceEnabled } from "../../../lib/pty";
import { ProjectRunArgsSchema, type ProjectRunArgs, type ProjectRunDeps } from "../../../lib/project-run";
import { projectRunCommand } from "../project-run";
import { named } from "../../../lib/__tests__/named-cases";

const sharedHome = mkdtempSync(join(tmpdir(), "use-code-cli-inproc-"));

const actualPty = await import("../../../lib/pty");
const actualProjects = await import("../../../lib/projects");

let fakePid = 100000;

function fakeSpawnPty(command: string, cwd: string, onData?: (data: Uint8Array) => void): PtyProc {
  const exitCode = command.includes("false") ? 1 : 0;
  let text = "";
  if (command.includes("pwd")) text = cwd;
  else if (command.includes("echo")) text = command.slice(command.indexOf("echo") + 4).trim();
  else if (command.includes("ls")) text = "file";
  if (text) queueMicrotask(() => onData?.(new TextEncoder().encode(`${text}\n`)));
  return {
    pid: ++fakePid,
    exited: Promise.resolve(exitCode),
    exitCode,
    terminal: { write: (data: string) => data, close: () => {} },
  } as unknown as PtyProc;
}

const resetPty = await bunMockModule("../../../lib/pty", () => ({
  ...actualPty,
  spawnPty: fakeSpawnPty,
}), import.meta.dir);

// Keep discovery empty so tests never scan the developer's real projects dir.
const resetProjects = await bunMockModule("../../../lib/projects", () => ({
  ...actualProjects,
  readProjects: async () => [],
}), import.meta.dir);

beforeAll(() => {
  setPtyJobPersistenceEnabled(false);
});

afterAll(() => {
  setPtyJobPersistenceEnabled(true);
  rmSync(sharedHome, { recursive: true, force: true });
  resetProjects();
  resetPty();
});

function args(input: Partial<ProjectRunArgs>): ProjectRunArgs {
  return ProjectRunArgsSchema.parse(input);
}

function setup() {
  const home = join(sharedHome, "case");
  mkdirSync(home, { recursive: true });

  const deps: ProjectRunDeps = {
    spawnDetachedHost: async ({ logPath, cwd, command }) => {
      const text = command.startsWith("echo ") ? `${command.slice(5)}\n` : "";
      writeFileSync(logPath, `Command: ${command}\nCwd: ${cwd}\n---\n${text}`);
      const pid = ++fakePid;
      return { jobId: `pty-test-${pid}`, pid };
    },
  };

  async function run(input: Partial<ProjectRunArgs>) {
    return projectRunCommand.create!(deps)(args(input));
  }

  return { home, run };
}

async function readUntil(logPath: string, token: string): Promise<string> {
  let content = "";
  for (let i = 0; i < 40; i++) {
    try { content = readFileSync(logPath, "utf8"); } catch {}
    if (content.includes(token)) break;
    if (i < 39) await Bun.sleep(5);
  }
  return content;
}

describe("project run (in-process command)", () => {
  it("runs the whole command line in the given project", async () => {
    await named("runs a command in the provided project with multiple words", async () => {
      const h = setup();
      const dir = join(h.home, "workdir");
      mkdirSync(dir);
      const res = await h.run({ project: dir, cmd: "echo hello world" });
      expect(res.success).toBe(true);
      expect(res.message).toContain("hello world");
    });
    await named("accepts a trailing command with flags", async () => {
      const h = setup();
      const res = await h.run({ cmd: "ls -la" });
      expect(res.success).toBe(true);
    });
    await named("supports an explicit target positional", async () => {
      const h = setup();
      const dir = join(h.home, "workdir2");
      mkdirSync(dir);
      const res = await h.run({ target: dir, cmd: "echo ok" });
      expect(res.success).toBe(true);
      expect(res.message).toContain("ok");
    });
    await named("keeps flags after the command as child arguments", async () => {
      const h = setup();
      const res = await h.run({ cmd: "echo --detach" });
      expect(res.success).toBe(true);
      expect(res.message).toContain("--detach");
    });
  });

  it("a missing command, a failing one and an unknown project are errors", async () => {
    await named("errors on missing command", async () => {
      const h = setup();
      const res = await h.run({});
      expect(res.success).toBe(false);
      expect(res.message).toContain("Command required");
    });
    await named("propagates exit code", async () => {
      const h = setup();
      const res = await h.run({ cmd: "false" });
      expect(res.success).toBe(false);
      expect(res.message).toContain("exit code: 1");
    });
    await named("reports missing project", async () => {
      const h = setup();
      const res = await h.run({ project: "/no/such/dir", cmd: "echo hi" });
      expect(res.success).toBe(false);
      expect(res.message).toContain("No project matches");
    });
  });

  it("--detach reports the job, in the message and in the data", async () => {
    await named("detaches and returns job metadata", async () => {
      const h = setup();
      const res = await h.run({ detach: true, cmd: "echo hello-detach" });
      expect(res.success).toBe(true);
      expect(res.message).toContain("Started in background");
      expect(res.message).toContain("PID:");
      expect(res.message).toContain("Log:");
      expect(res.message).toContain("jobId:");
    });
    await named("detached result exposes cwd/jobId/pid/log/background", async () => {
      const h = setup();
      const res = await h.run({ detach: true, cmd: "echo json-detach" });
      expect(res.success).toBe(true);
      const data = res.data as Record<string, unknown>;
      expect(data.background).toBe(true);
      expect(data.cwd).toBeTruthy();
      expect(data.jobId).toBeTruthy();
      expect(typeof data.pid).toBe("number");
      expect(data.log).toBeTruthy();
      const content = await readUntil(data.log as string, "json-detach");
      expect(content).toContain("json-detach");
    });
  });

  it("foreground result exposes jobId and exit code", async () => {
    const h = setup();
    const res = await h.run({ cmd: "echo fg-jobid" });
    expect(res.success).toBe(true);
    const data = res.data as Record<string, unknown>;
    expect(data.jobId).toBeTruthy();
    expect(data.exitCode).toBe(0);
  });

  it("detached web path never spawns the PTY in-process", async () => {
    const h = setup();
    let spawnCalls = 0;
    let registered = 0;
    const res = await projectRunCommand.create!({
      spawnDetachedHost: async ({ logPath, cwd, command }) => {
        writeFileSync(logPath, `Command: ${command}\nCwd: ${cwd}\n---\n`);
        return { jobId: "pty-detached-1", pid: 5150 };
      },
      spawnPtyImpl: (() => { spawnCalls++; throw new Error("must not spawn in-process"); }) as any,
      registerJobImpl: (async () => { registered++; return "local"; }) as any,
    })(args({ project: h.home, detach: true, detachOwner: "cli", cmd: "echo detached" }));
    expect(res.success).toBe(true);
    expect(spawnCalls).toBe(0);
    expect(registered).toBe(0);
  });

  it("passes watchScreen and kind through to the detached host", async () => {
    const h = setup();
    let received: Record<string, unknown> | undefined;
    const res = await projectRunCommand.create!({
      spawnDetachedHost: async (input) => {
        received = input as unknown as Record<string, unknown>;
        writeFileSync(input.logPath, `Command: ${input.command}\nCwd: ${input.cwd}\n---\n`);
        return { jobId: "pty-detached-2", pid: 5151 };
      },
    })(args({ project: h.home, detach: true, cmd: "echo watch", watchScreen: true, kind: "session" }));
    expect(res.success).toBe(true);
    expect(received?.watchScreen).toBe(true);
    expect(received?.kind).toBe("session");
  });

  it("a detached job over the limit, or whose host does not start, is an error", async () => {
    await named("enforces MAX_LIVE_JOBS from the journal for detached jobs", async () => {
      const h = setup();
      const res = await projectRunCommand.create!({
        countLiveJobsImpl: async () => MAX_LIVE_JOBS,
        spawnDetachedHost: async () => { throw new Error("must not spawn past the limit"); },
      })(args({ project: h.home, detach: true, cmd: "echo over-limit" }));
      expect(res.success).toBe(false);
      expect(res.message).toContain("too many live jobs");
      expect(res.data?.statusCode).toBe(429);
    });
    await named("reports a detached host that fails to start", async () => {
      const h = setup();
      const res = await projectRunCommand.create!({
        spawnDetachedHost: async () => { throw new Error("detached PTY host did not start"); },
      })(args({ project: h.home, detach: true, cmd: "echo never-starts" }));
      expect(res.success).toBe(false);
      expect(res.message).toBe("Failed to start detached PTY: Error: detached PTY host did not start");
      expect(res.data?.statusCode).toBe(500);
    });
  });
});
