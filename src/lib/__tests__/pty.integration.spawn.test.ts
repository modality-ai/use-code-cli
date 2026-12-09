import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setBunSpawnForTests, spawnPty } from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-spawn-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

// Each test owns its PTY and output buffer, so they run concurrently.
describe.concurrent("spawnPty integration (real PTY) - spawn/batch", () => {
  it("fast mode strips CLAUDE* vars from process.env and opts.env and forces TERM", async () => {
    const savedChildSession = process.env.CLAUDE_CODE_CHILD_SESSION;
    process.env.CLAUDE_CODE_CHILD_SESSION = "parent";
    let output = "";
    try {
      const proc = spawnPty("ignored", tmpdir(), (data) => {
        output += new TextDecoder().decode(data);
      }, {
        fast: true,
        argv: ["env"],
        env: { CLAUDE_CODE_SESSION_ID: "child", PTY_TEST_MARKER: "marker-value", TERM: "should-be-overridden" },
      });
      await proc.exited;
      expect(output).toContain("PTY_TEST_MARKER=marker-value");
      expect(output).not.toContain("CLAUDE_CODE_CHILD_SESSION");
      expect(output).not.toContain("CLAUDE_CODE_SESSION_ID");
      expect(output).toContain("TERM=xterm-256color");
      expect(output).not.toContain("TERM=should-be-overridden");
    } finally {
      if (savedChildSession === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION;
      else process.env.CLAUDE_CODE_CHILD_SESSION = savedChildSession;
    }
  });

  it("batches output in order and flushes the last chunk on exit (real PTY)", async () => {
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

  it("delivers batched chunks separately without a merged copy (real PTY)", async () => {
    const received: Uint8Array[] = [];
    // Two temporally separate bursts: the 20 ms gap far exceeds the batching
    // window (one setTimeout(0) tick), so the PTY delivers at least two reads
    // instead of relying on a rapid write burst happening to be coalesced
    // differently under load.
    const proc = spawnPty("unused", tmpdir(), (data) => { received.push(data); }, {
      fast: true,
      argv: ["sh", "-c", "for i in $(seq 1 20); do printf \"%03d\" $i; done; sleep 0.02; for i in $(seq 21 40); do printf \"%03d\" $i; done"],
    });
    try {
      const expected = Array.from({ length: 40 }, (_, i) => String(i + 1).padStart(3, "0")).join("");
      for (let i = 0; i < 500; i++) {
        const bytes = received.reduce((total, chunk) => total + chunk.length, 0);
        if (bytes >= expected.length) break;
        await Bun.sleep(2);
      }
      const actual = received.map((chunk) => new TextDecoder().decode(chunk)).join("");
      expect(actual).toBe(expected);
      expect(received.length).toBeGreaterThan(1);
      // Number of PTY reads varies with coalescing, so assert the invariant in
      // one expect rather than looping (a per-chunk loop makes the suite's
      // expect() count timing-dependent).
      expect(received.every((chunk) => chunk.length < expected.length)).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("batchOutput=false delivers the same output without coalescing (real PTY)", async () => {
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
