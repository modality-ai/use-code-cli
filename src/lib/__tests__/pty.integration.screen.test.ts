import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getScreen, registerJob, spawnPty } from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-screen-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("getScreen integration (real PTY + xterm) - render", () => {
  async function waitForScreen(jobId: string, text: string): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const screen = getScreen(jobId);
      if (screen?.includes(text)) return screen;
      await Bun.sleep(10);
    }
    throw new Error(`screen did not contain ${text}`);
  }

  it("returns the last rendered screen", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'ready\\r\\nsecond\\r\\n'; sleep 0.3"],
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
      argv: ["sh", "-c", "printf '12345678901234567890'; sleep 0.3"],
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
});
