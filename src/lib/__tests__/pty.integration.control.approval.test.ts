import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getJob, registerJob, spawnPty, writeJobApproval } from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-control-approval-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("control socket IPC integration (real Unix socket + PTY) - approval", () => {
  let controlProc: ReturnType<typeof spawnPty> | undefined;
  let controlJobId = "";
  let controlPath = "";

  beforeAll(async () => {
    controlProc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "sleep 5"],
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
