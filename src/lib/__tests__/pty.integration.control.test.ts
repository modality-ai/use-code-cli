import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SH_BIN } from "../../config/macos-bins";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getJob,
  listJobs,
  readJobScreen,
  registerJob,
  sendJobInput,
  spawnPty,
  writeJobApproval,
} from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-control-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("control socket IPC integration (real Unix socket + PTY) - protocol", () => {
  async function controlFragments(controlPath: string, fragments: string[]): Promise<string> {
    const socket = createConnection(controlPath);
    socket.setEncoding("utf8");
    let reply = "";
    const closed = new Promise<void>((resolve) => {
      socket.on("data", (chunk) => { reply += chunk as string; });
      socket.on("close", resolve);
      socket.on("error", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        void (async () => {
          for (const fragment of fragments) {
            socket.write(fragment);
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
          }
          resolve();
        })();
      });
    });
    await closed;
    socket.destroy();
    return reply;
  }

  let controlProc: ReturnType<typeof spawnPty> | undefined;
  let controlJobId = "";
  let controlPath = "";

  beforeAll(async () => {
    controlProc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: [SH_BIN, "-c", "sleep 5"],
    });
    controlJobId = await registerJob(controlProc);
    controlPath = getJob(controlJobId)?.control?.path ?? "";
    for (let i = 0; i < 100 && !controlPath; i++) {
      await Bun.sleep(10);
      controlPath = getJob(controlJobId)?.control?.path ?? "";
    }
    if (!controlPath) throw new Error("control socket not ready");
  });

  afterAll(async () => {
    if (controlProc) {
      controlProc.kill();
      await controlProc.exited;
    }
  });

  it("serves the screen and accepts keystrokes from another caller", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: [SH_BIN, "-c", "printf 'ipc-ready\\r\\n'; sleep 0.5"],
    });
    try {
      const jobId = await registerJob(proc);
      const procControlPath = (await listJobs()).find((job) => job.jobId === jobId)?.controlPath;
      expect(procControlPath).toBeTruthy();

      let screen: string | null = null;
      for (let i = 0; i < 100; i++) {
        screen = await readJobScreen(procControlPath!);
        if (screen?.includes("ipc-ready")) break;
        await Bun.sleep(10);
      }
      expect(screen).toContain("ipc-ready");
      expect(await sendJobInput(procControlPath!, "x")).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("rejects oversized keystrokes at the control socket", async () => {
    expect(controlPath).toBeTruthy();
    expect(await sendJobInput(controlPath, "x".repeat(65_537))).toBe(false);
  });

  it("parses a JSON request fragmented across chunks", async () => {
    expect(controlPath).toBeTruthy();
    const request = JSON.stringify({ type: "input", data: "frag" });
    const reply = await controlFragments(controlPath, [request.slice(0, 5), request.slice(5), "\n"]);
    expect(reply).toBe(`${JSON.stringify({ ok: true })}\n`);
  });

  it("destroys the socket when accumulated input exceeds the cap", async () => {
    expect(controlPath).toBeTruthy();
    const reply = await controlFragments(controlPath, ["x".repeat(70_000), "x".repeat(70_000)]);
    expect(reply).toBe("");
  });

});

describe("control socket IPC integration (real Unix socket + PTY) - approval", () => {
  let controlProc: ReturnType<typeof spawnPty> | undefined;
  let controlJobId = "";
  let controlPath = "";

  beforeAll(async () => {
    controlProc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: [SH_BIN, "-c", "sleep 5"],
    });
    controlJobId = await registerJob(controlProc);
    controlPath = getJob(controlJobId)?.control?.path ?? "";
    for (let i = 0; i < 100 && !controlPath; i++) {
      await Bun.sleep(10);
      controlPath = getJob(controlJobId)?.control?.path ?? "";
    }
    if (!controlPath) throw new Error("control socket not ready");
  });

  afterAll(async () => {
    if (controlProc) {
      controlProc.kill();
      await controlProc.exited;
    }
  });

  it("returns true when writeJobApproval receives an ok JSON reply", async () => {
    expect(controlPath).toBeTruthy();
    expect(await writeJobApproval(controlPath)).toBe(true);
  });

  it("returns false when writeJobApproval receives ok:false", async () => {
    const path = join(tmpdir(), `fake-ok-false-${Date.now()}.sock`);
    try { rmSync(path); } catch {}
    const server = createServer((socket) => {
      socket.on("data", () => socket.end(`${JSON.stringify({ ok: false })}\n`));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    try {
      expect(await writeJobApproval(path)).toBe(false);
    } finally {
      server.close();
      try { rmSync(path); } catch {}
    }
  });

  it("returns false when writeJobApproval receives a malformed reply", async () => {
    const path = join(tmpdir(), `fake-malformed-${Date.now()}.sock`);
    try { rmSync(path); } catch {}
    const server = createServer((socket) => {
      socket.on("data", () => socket.end("garbage\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    try {
      expect(await writeJobApproval(path)).toBe(false);
    } finally {
      server.close();
      try { rmSync(path); } catch {}
    }
  });

  it("returns false when writeJobApproval cannot reach the control socket", async () => {
    const path = join(tmpdir(), `missing-control-${Date.now()}.sock`);
    try { rmSync(path); } catch {}
    expect(await writeJobApproval(path)).toBe(false);
  });
});
