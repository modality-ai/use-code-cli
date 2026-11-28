import { Terminal } from "@xterm/headless";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv, getScreen, listJobs, readJobScreen, registerJob, sendJobInput, spawnPty } from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-screen-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("cleanEnv", () => {
  const saved: Record<string, string | undefined> = {};
  const tracked = ["FOO", "CLAUDE_CODE_CHILD_SESSION", "CLAUDECODE", "TERM"];

  afterEach(() => {
    for (const k of tracked) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("strips CLAUDE* env vars and forces TERM=xterm-256color", () => {
    for (const k of tracked) saved[k] = process.env[k];
    process.env.FOO = "bar";
    process.env.CLAUDE_CODE_CHILD_SESSION = "1";
    process.env.CLAUDECODE = "1";
    delete process.env.TERM;

    const env = cleanEnv();
    expect(env.FOO).toBe("bar");
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.TERM).toBe("xterm-256color");
  });
});

describe("spawnPty", () => {
  it("rejects fast mode without argv", () => {
    expect(() => spawnPty("ignored", tmpdir(), undefined, { fast: true })).toThrow("non-empty argv");
  });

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
    const proc = spawnPty("ignored", tmpdir(), (data) => {
      output += new TextDecoder().decode(data);
    }, {
      fast: true,
      argv: ["env"],
      env: { PTY_TEST_MARKER: "marker-value" },
    });
    await proc.exited;
    expect(output).toContain("PTY_TEST_MARKER=marker-value");
    expect(output).not.toContain("-lic");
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

  it("batches output in order and flushes the last chunk on exit", async () => {
    let output = "";
    const proc = spawnPty("unused", tmpdir(), (data) => {
      output += new TextDecoder().decode(data);
    }, {
      fast: true,
      argv: ["sh", "-c", "for i in $(seq 1 20); do printf '%04d' $i; done"],
    });
    await proc.exited;
    expect(output).toBe(Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(4, "0")).join(""));
  });

  it("batchOutput=false delivers the same output without coalescing", async () => {
    let output = "";
    const proc = spawnPty("unused", tmpdir(), (data) => {
      output += new TextDecoder().decode(data);
    }, {
      fast: true,
      argv: ["sh", "-c", "for i in $(seq 1 20); do printf '%04d' $i; done"],
      batchOutput: false,
    });
    await proc.exited;
    expect(output).toBe(Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(4, "0")).join(""));
  });
});

describe("getScreen", () => {
  async function waitForScreen(jobId: string, text: string): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const screen = getScreen(jobId);
      if (screen?.includes(text)) return screen;
      await Bun.sleep(10);
    }
    throw new Error(`screen did not contain ${text}`);
  }

  it("returns null for an unknown job", () => {
    expect(getScreen("pty-missing")).toBeNull();
  });

  it("returns the last rendered screen", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'ready\\r\\nsecond\\r\\n'; sleep 1"],
    });
    const jobId = await registerJob(proc);
    try {
      const screen = await waitForScreen(jobId, "second");
      expect(screen).toContain("ready");
      expect(screen.endsWith("second")).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("respects cols and rows", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf '12345678901234567890'; sleep 1"],
      cols: 10,
      rows: 3,
    });
    const jobId = await registerJob(proc);
    try {
      const screen = await waitForScreen(jobId, "1234567890");
      for (const line of screen.split("\n")) expect(line.length).toBeLessThanOrEqual(10);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("disposes the terminal on exit", async () => {
    const originalDispose = Terminal.prototype.dispose;
    let disposed = 0;
    Terminal.prototype.dispose = function () {
      disposed += 1;
      return originalDispose.call(this);
    };
    try {
      const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["true"] });
      const jobId = await registerJob(proc);
      getScreen(jobId); // materialize the lazy terminal before exit
      await proc.exited;
      await Bun.sleep(20);
      expect(disposed).toBeGreaterThan(0);
    } finally {
      Terminal.prototype.dispose = originalDispose;
    }
  });
});

describe("control socket IPC", () => {
  it("serves the screen and accepts keystrokes from another caller", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'ipc-ready\\r\\n'; sleep 1"],
    });
    try {
      const jobId = await registerJob(proc);
      const controlPath = (await listJobs()).find((job) => job.jobId === jobId)?.controlPath;
      expect(controlPath).toBeTruthy();

      let screen: string | null = null;
      for (let i = 0; i < 100; i++) {
        screen = await readJobScreen(controlPath!);
        if (screen?.includes("ipc-ready")) break;
        await Bun.sleep(10);
      }
      expect(screen).toContain("ipc-ready");
      expect(await sendJobInput(controlPath!, "x")).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("rejects oversized keystrokes at the control socket", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "sleep 2"],
    });
    try {
      const jobId = await registerJob(proc);
      const controlPath = (await listJobs()).find((job) => job.jobId === jobId)?.controlPath;
      expect(controlPath).toBeTruthy();
      expect(await sendJobInput(controlPath!, "x".repeat(65_537))).toBe(false);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});
