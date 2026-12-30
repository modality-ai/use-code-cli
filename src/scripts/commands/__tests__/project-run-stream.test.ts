import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectRunStreamMode } from "../../../lib/project-run-stream-mode";
import { projectRunStreamCommand } from "../project-run-stream";
import { named } from "../../../lib/__tests__/named-cases";

const { projectRunStream } = projectRunStreamCommand._internal;

function spawnHarness() {
  let onDataCb: ((data: Uint8Array) => void) | undefined;
  let resolveExited!: (code: number) => void;
  let rejectExited!: (err: unknown) => void;
  const exited = new Promise<number>((resolve, reject) => {
    resolveExited = resolve;
    rejectExited = reject;
  });
  let resolveSpawned!: () => void;
  const spawned = new Promise<void>((resolve) => { resolveSpawned = resolve; });
  const spawnPtyImpl = (_cmd: any, _cwd: any, onData: any) => {
    onDataCb = onData;
    resolveSpawned();
    return {
      pid: 4242,
      exited,
      terminal: { unref() {} },
      unref() {},
    } as any;
  };
  return {
    spawnPtyImpl,
    onData: (d: Uint8Array | string) =>
      onDataCb?.(typeof d === "string" ? Buffer.from(d) : d),
    spawned,
    resolveExited: (code: number) => resolveExited(code),
    rejectExited: (err: unknown) => rejectExited(err),
  };
}

function captureStdout() {
  const writes: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: any) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return true;
  }) as any;
  return { writes, restore: () => { process.stdout.write = orig; } };
}

describe("project-run-stream (existing pass-through)", () => {
  it("streams foreground output including pre-controller chunks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prs-"));
    try {
      let onDataCb: ((data: Uint8Array) => void) | undefined;
      let resolveExited!: (code: number) => void;
      const result = await projectRunStream(
        { target: dir, cmd: "x", detach: false, keepAlive: false },
        {
          spawnPtyImpl: (_cmd, _cwd, onData) => {
            onDataCb = onData;
            onData?.(Buffer.from("pr"));
            onData?.(Buffer.from("e"));
            return {
              pid: 5151,
              exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
              terminal: { unref() {} },
              unref() {},
            } as any;
          },
          registerJobImpl: async () => "job-stream-1",
        },
      );
      expect(result!.success).toBe(true);
      const { stream, jobId, pid } = result!.data as { stream: ReadableStream<Uint8Array>; jobId: string; pid: number };
      expect(jobId).toBe("job-stream-1");
      expect(pid).toBe(5151);

      const reader = stream.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!).toString()).toBe("pre");

      onDataCb?.(Buffer.from("post"));
      resolveExited(0);

      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString();
      expect(text).toBe("post\n[exit code: 0]\n");

      const fullText = "pre" + text;
      expect(fullText).toContain("prepost");
      expect(fullText).toContain("[exit code: 0]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("project-run-stream JSONL done signal", () => {
  beforeEach(() => setProjectRunStreamMode("jsonl"));
  afterEach(() => setProjectRunStreamMode("none"));

  async function runJsonl(dir: string, emit: (h: ReturnType<typeof spawnHarness>) => Promise<void>) {
    const h = spawnHarness();
    const cap = captureStdout();
    const runPromise = projectRunStream(
      { target: dir, cmd: "x", detach: false, keepAlive: false },
      { spawnPtyImpl: h.spawnPtyImpl, registerJobImpl: async () => "job-1" },
    );
    await h.spawned;
    await emit(h);
    await runPromise;
    cap.restore();
    const raw = cap.writes.join("");
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    const parsed = lines.map((l) => JSON.parse(l));
    return { parsed, raw, lines };
  }

  it("1. chunk lines: done:false, success:true, exact message, cwd/jobId/pid, no terminal keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prs-"));
    try {
      const { parsed } = await runJsonl(dir, async (h) => {
        h.onData("one");
        h.onData("two");
        h.resolveExited(0);
      });
      const chunks = parsed.filter((l: any) => l.done === false);
      expect(chunks.length).toBe(2);
      expect(chunks[0].message).toBe("one");
      expect(chunks[1].message).toBe("two");
      for (const c of chunks) {
        expect(c.success).toBe(true);
        expect(c.data.cwd).toBeTruthy();
        expect(c.data.jobId).toBe("job-1");
        expect(c.data.pid).toBe(4242);
        expect(c.data.exitCode).toBeUndefined();
        expect(c.data.doneReason).toBeUndefined();
        expect(c.error).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2. exactly one done:true line, always last, even for a silent command", async () => {
    await named("2. exactly one done:true last; success exit has sentinel message, exitCode 0, doneReason exit", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prs-"));
      try {
        const { parsed } = await runJsonl(dir, async (h) => {
          h.onData("one");
          h.resolveExited(0);
        });
        const finishLines = parsed.filter((l: any) => l.done === true);
        expect(finishLines.length).toBe(1);
        expect(parsed[parsed.length - 1].done).toBe(true);
        const t = finishLines[0];
        expect(t.success).toBe(true);
        expect(t.message).toContain("[exit code: 0]");
        expect(t.data.exitCode).toBe(0);
        expect(t.data.doneReason).toBe("exit");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    await named("5. silent command: exactly one JSONL line and it is the finish line", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prs-"));
      try {
        const { parsed, lines } = await runJsonl(dir, async (h) => {
          h.resolveExited(0);
        });
        expect(lines.length).toBe(1);
        expect(parsed[0].done).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("3. a nonzero exit and a broken stream finish with success:false and their own error code", async () => {
    await named("3. nonzero exit: terminal success:false, exitCode 7, error.code E_COMMAND_FAILED, one finish line", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prs-"));
      try {
        const { parsed } = await runJsonl(dir, async (h) => {
          h.onData("oops");
          h.resolveExited(7);
        });
        const finishLines = parsed.filter((l: any) => l.done === true);
        expect(finishLines.length).toBe(1);
        const t = finishLines[0];
        expect(t.success).toBe(false);
        expect(t.data.exitCode).toBe(7);
        expect(t.error.code).toBe("E_COMMAND_FAILED");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    await named("4. proc.exited rejection: terminal success:false, exitCode null, doneReason error, E_STREAM_ERROR, stream closes", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prs-"));
      try {
        const { parsed } = await runJsonl(dir, async (h) => {
          h.onData("x");
          h.rejectExited(new Error("boom"));
        });
        const finishLines = parsed.filter((l: any) => l.done === true);
        expect(finishLines.length).toBe(1);
        const t = finishLines[0];
        expect(t.success).toBe(false);
        expect(t.data.exitCode).toBeNull();
        expect(t.data.doneReason).toBe("error");
        expect(t.error.code).toBe("E_STREAM_ERROR");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("6. split/multibyte chunks and decoder tail: tail before finish, no dup finish, no blank lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prs-"));
    try {
      const h = spawnHarness();
      const cap = captureStdout();
      const runPromise = projectRunStream(
        { target: dir, cmd: "x", detach: false, keepAlive: false },
        { spawnPtyImpl: h.spawnPtyImpl, registerJobImpl: async () => "job-1" },
      );
      await h.spawned;
      h.onData(Buffer.from([0xc3]));
      h.onData(Buffer.from([0xa9]));
      h.resolveExited(0);
      h.onData(Buffer.from([0xa9]));
      h.resolveExited(0);
      await runPromise;
      cap.restore();
      const raw = cap.writes.join("");
      const lines = raw.split("\n").filter((l) => l.trim() !== "");
      const parsed = lines.map((l) => JSON.parse(l));
      expect(raw.split("\n").every((l) => l === "" || l.trim() !== "")).toBe(true);
      const finishLines = parsed.filter((l: any) => l.done === true);
      expect(finishLines.length).toBe(1);
      const joined = parsed.map((l: any) => l.message).join("");
      expect(joined).toContain("é");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("7. joining message fields equals old raw text including sentinel; raw-mode unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prs-"));
    try {
      // JSONL path
      setProjectRunStreamMode("jsonl");
      const h = spawnHarness();
      const cap = captureStdout();
      const runPromise = projectRunStream(
        { target: dir, cmd: "x", detach: false, keepAlive: false },
        { spawnPtyImpl: h.spawnPtyImpl, registerJobImpl: async () => "job-1" },
      );
      await h.spawned;
      h.onData("one");
      h.onData("two");
      h.resolveExited(0);
      await runPromise;
      cap.restore();
      const jsonlRaw = cap.writes.join("");
      const jsonlLines = jsonlRaw.split("\n").filter((l) => l.trim() !== "");
      const parsed = jsonlLines.map((l) => JSON.parse(l));
      const joined = parsed.map((l: any) => l.message).join("");
      // raw-mode path
      setProjectRunStreamMode("raw");
      const h2 = spawnHarness();
      const cap2 = captureStdout();
      const runPromise2 = projectRunStream(
        { target: dir, cmd: "x", detach: false, keepAlive: false },
        { spawnPtyImpl: h2.spawnPtyImpl, registerJobImpl: async () => "job-1" },
      );
      await h2.spawned;
      h2.onData("one");
      h2.onData("two");
      h2.resolveExited(0);
      await runPromise2;
      cap2.restore();
      const rawOut = cap2.writes.join("");
      expect(joined).toContain("onetwo");
      expect(joined).toBe(rawOut);
    } finally {
      setProjectRunStreamMode("none");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("8. args.jsonl override works even when mode is not jsonl", async () => {
    setProjectRunStreamMode("none");
    const dir = mkdtempSync(join(tmpdir(), "prs-"));
    try {
      const h = spawnHarness();
      const cap = captureStdout();
      const runPromise = projectRunStream(
        { target: dir, cmd: "x", detach: false, keepAlive: false, jsonl: true } as any,
        { spawnPtyImpl: h.spawnPtyImpl, registerJobImpl: async () => "job-1" },
      );
      await h.spawned;
      h.onData("hi");
      h.resolveExited(0);
      await runPromise;
      cap.restore();
      const lines = cap.writes.join("").split("\n").filter((l) => l.trim() !== "");
      expect(lines.length).toBe(2);
      for (const l of lines) JSON.parse(l);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
