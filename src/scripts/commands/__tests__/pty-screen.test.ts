import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getScreen, registerJob, spawnPty } from "../../../lib/pty";
import { ptyScreenCommand } from "../pty-screen";

const testHome = mkdtempSync(join(tmpdir(), "pty-screen-command-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

async function waitForScreen(jobId: string, text: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (getScreen(jobId)?.includes(text)) return;
    await Bun.sleep(10);
  }
  throw new Error(`screen did not contain ${text}`);
}

describe("pty-screen", () => {
  it("prints the current screen for a live job", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'screen-ready\\r\\n'; sleep 1"],
    });
    const jobId = await registerJob(proc);
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      await waitForScreen(jobId, "screen-ready");
      const result = await ptyScreenCommand.execute({ jobId } as any);
      expect(result.success).toBe(true);
      expect(result.data?.statusCode).toBe(200);
      expect(result.data?.screen).toContain("screen-ready");
      expect(lines.join("\n")).toContain("screen-ready");
    } finally {
      console.log = originalLog;
      proc.kill();
      await proc.exited;
    }
  });

  it("reads the screen through the control socket when the job is not local", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      const result = await ptyScreenCommand.create({
        getScreen: () => null,
        listJobs: async () => [{ jobId: "pty-remote-1", controlPath: "/tmp/pty-remote.sock" }] as any,
        readScreen: async (controlPath) => {
          expect(controlPath).toBe("/tmp/pty-remote.sock");
          return "remote-screen";
        },
      })({ jobId: "pty-remote-1" } as any);
      expect(result.success).toBe(true);
      expect(result.data?.screen).toBe("remote-screen");
      expect(lines.join("\n")).toBe("remote-screen");
    } finally {
      console.log = originalLog;
    }
  });

  it("returns 404 copy for a missing job", async () => {
    const result = await ptyScreenCommand.execute({ jobId: "pty-999999-999" } as any);
    expect(result.success).toBe(false);
    expect(result.message).toBe("No screen buffer for job pty-999999-999 (job missing or exited).");
    expect(result.data?.statusCode).toBe(404);
  });
});
