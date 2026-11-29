import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getControlTarget, getJob, registerJob, setBunSpawnForTests, spawnPty } from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-core-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("spawnPty integration (real PTY) - core", () => {
  it("keeps the shell path as the default", async () => {
    let output = "";
    const proc = spawnPty("echo shell-mode", tmpdir(), (data) => {
      output += new TextDecoder().decode(data);
    });
    await proc.exited;
    expect(output).toContain("shell-mode");
  });

  it("fast mode uses argv without a shell and merges caller env", async () => {
    let output = "";
    let capturedArgv: string[] | undefined;
    setBunSpawnForTests((argv, options) => {
      capturedArgv = [...argv];
      return Bun.spawn(argv, options);
    });
    try {
      const proc = spawnPty("ignored", tmpdir(), (data) => {
        output += new TextDecoder().decode(data);
      }, {
        fast: true,
        argv: ["env"],
        env: { PTY_TEST_MARKER: "marker-value" },
      });
      await proc.exited;
      expect(capturedArgv).toEqual(["env"]);
      expect(capturedArgv?.[0]).not.toBe("bash");
      expect(output).toContain("PTY_TEST_MARKER=marker-value");
      // Assert against command output shape, not inherited ambient env vars which may contain "-lic".
      expect(output).not.toMatch(/(^|\n)_[^=]*=.*-lic/);
    } finally {
      setBunSpawnForTests(undefined);
    }
  });

  it("fast mode keeps caller env but strips CLAUDE* markers", async () => {
    let output = "";
    const proc = spawnPty("ignored", tmpdir(), (data) => {
      output += new TextDecoder().decode(data);
    }, {
      fast: true,
      argv: ["env"],
      env: { CLAUDE_CODE_SESSION_ID: "child", PTY_TEST_MARKER: "marker-value" },
    });
    await proc.exited;
    expect(output).toContain("PTY_TEST_MARKER=marker-value");
    expect(output).not.toContain("CLAUDE_CODE_SESSION_ID");
  });
});

describe("control socket IPC integration (real Unix socket + PTY) - core", () => {
  it("uses the local control path without listing persisted jobs", async () => {
    const controlProc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "sleep 5"],
    });
    try {
      const controlJobId = await registerJob(controlProc);
      let controlPath = getJob(controlJobId)?.control?.path ?? "";
      for (let i = 0; i < 100 && !controlPath; i++) {
        await Bun.sleep(10);
        controlPath = getJob(controlJobId)?.control?.path ?? "";
      }
      expect(controlPath).toBeTruthy();
      let listed = false;
      const target = await getControlTarget(controlJobId, async () => {
        listed = true;
        throw new Error("listJobs must not run for a local job");
      });
      expect(listed).toBe(false);
      expect(target).toEqual({ pid: controlProc.pid, controlPath, approvable: true });
    } finally {
      controlProc.kill();
      await controlProc.exited;
    }
  });
});
