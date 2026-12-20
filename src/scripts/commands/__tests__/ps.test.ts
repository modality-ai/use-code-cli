import { describe, expect, it } from "bun:test";
import { normalizeCliArgv } from "../../../lib/cli-argv";
import { PTY_STREAM_RESET_FRAME } from "../../../lib/pty";
import { psCommand } from "../ps";

function fakeJob(jobId: string, live: boolean) {
  return { jobId, pid: 4242, live, status: live ? "running" : "exited" } as any;
}

function captureTable(overrides: Record<string, any> = {}) {
  const calls: Array<{ headers: string[]; rows: string[][]; opts?: any }> = [];
  const deps: Record<string, any> = {
    renderTable: (headers: string[], rows: string[][], opts?: any) => {
      calls.push({ headers, rows, opts });
    },
    isJsonMode: () => false,
    ...overrides,
  };
  return { deps, calls };
}

function emitter() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  return {
    on(event: string, listener: (...args: any[]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: any[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    count(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

function fakeStdin(tty = true) {
  const bus = emitter();
  const modes: boolean[] = [];
  return {
    isTTY: tty,
    modes,
    setRawMode: (enabled: boolean) => { modes.push(enabled); },
    resume() {},
    pause() {},
    on: bus.on,
    off: bus.off,
    emit: bus.emit,
    count: bus.count,
  };
}

function attachDeps(overrides: Record<string, any> = {}) {
  const stdin = fakeStdin(overrides.tty !== false);
  const signals = emitter();
  const screens: string[] = [];
  const inputs: string[] = [];
  let pollFn: (() => void) | undefined;
  let intervalCalls = 0;
  let cleared = 0;
  const deps: Record<string, any> = {
    stdin,
    signals,
    getControlTarget: async () => ({
      pid: 4242,
      controlPath: "/tmp/pty.sock",
      approvable: true,
    }),
    // Hermetic: never read the real session files when a job id misses.
    findPtyLaunchForSession: async () => ({ error: "no session" }),
    // Phase 1 cases intentionally exercise the snapshot fallback path.
    readStream: async () => ({ kind: "unsupported" }),
    readScreen: async () => "screen-1",
    sendInput: async (_controlPath: string, data: string) => {
      inputs.push(data);
      return true;
    },
    render: (screen: string) => { screens.push(screen); },
    setInterval: (fn: () => void) => { intervalCalls++; pollFn = fn; return "timer"; },
    clearInterval: () => { cleared++; },
    ...overrides,
  };
  return {
    deps,
    stdin,
    signals,
    screens,
    inputs,
    poll: () => pollFn?.(),
    pollStarts: () => intervalCalls,
    cleared: () => cleared,
    detach: () => {
      stdin.emit("data", Buffer.from([0x1d]));
      stdin.emit("data", Buffer.from([0x1d]));
    },
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function streamFrame(cursor: number, text: string, reset = false) {
  return { kind: "frame" as const, cursor, data: new TextEncoder().encode(text), reset };
}

function rawAttachDeps(frames: Array<ReturnType<typeof streamFrame>>, overrides: Record<string, any> = {}) {
  let index = 0;
  let emitEvent: ((event: any) => void) | undefined;
  let subscribedCursor: number | undefined;
  let closes = 0;
  const cursors: number[] = [];
  const output: Array<string | Uint8Array> = [];
  const resizeCalls: Array<{ cols: number; rows: number }> = [];
  const events: string[] = [];
  let size = { cols: 100, rows: 30 };
  const t = attachDeps({
    readStream: async (_path: string, cursor: number) => {
      cursors.push(cursor);
      return frames[Math.min(index++, frames.length - 1)]!;
    },
    subscribeStream: (_path: string, cursor: number, onEvent: (event: any) => void) => {
      subscribedCursor = cursor;
      emitEvent = onEvent;
      return { close: () => { closes++; } };
    },
    resizeTerminal: async (_path: string, cols: number, rows: number) => {
      resizeCalls.push({ cols, rows });
      events.push(`resize ${cols}x${rows}`);
      return { ok: true, statusCode: 200 };
    },
    writeOutput: (data: string | Uint8Array) => {
      output.push(data);
      events.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    getSize: () => size,
    ...overrides,
  });
  return {
    ...t,
    cursors,
    output,
    resizeCalls,
    events,
    outputText: () => output.map((part) =>
      typeof part === "string" ? part : Buffer.from(part).toString("utf8")).join(""),
    setSize: (cols: number, rows: number) => { size = { cols, rows }; },
    subscribedCursor: () => subscribedCursor,
    closes: () => closes,
    pushFrame: (cursor: number, text: string, reset = false) => emitEvent?.({
      kind: "frame",
      frame: { cursor, data: new TextEncoder().encode(text), reset },
    }),
    pushUnsupported: () => emitEvent?.({ kind: "unsupported" }),
    pushError: (message: string, statusCode = 500) => emitEvent?.({ kind: "error", message, statusCode }),
    pushClose: () => emitEvent?.({ kind: "close" }),
  };
}

describe("ps", () => {
  it("renders jobs through the shared table with compact status, elapsed, and command", async () => {
    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const t = captureTable();
      const result = await psCommand.create!({
        ...t.deps,
        listJobs: async () => [
          {
            jobId: "pty-1-4242",
            pid: 4242,
            status: "running",
            startedAt: now - 3661_000,
            command: "bun run dev",
          },
          {
            jobId: "pty-1-9999",
            pid: 9999,
            status: "exited",
            startedAt: now - 65_000,
            finishedAt: now - 5_000,
            log: "/tmp/pty.log",
          },
        ] as any,
      })({ all: true } as any);
      expect(result.success).toBe(true);
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0]!.headers).toEqual(["PID", "JOB", "STAT", "ELAPSED", "COMMAND"]);
      expect(t.calls[0]!.rows).toEqual([
        ["4242", "pty-1-4242", "R", "01:01:01", "bun run dev"],
        ["9999", "pty-1-9999", "Z", "00:01:00", "/tmp/pty.log"],
      ]);
      expect(t.calls[0]!.opts.align).toEqual(["right", "left", "left", "left", "left"]);
      expect(t.calls[0]!.opts.align[0]).toBe("right");
      expect(result.data).toHaveLength(2);
      expect(result.data[0]!.jobId).toBe("pty-1-4242");
    } finally {
      Date.now = originalNow;
    }
  });

  it("lists only running jobs by default", async () => {
    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const t = captureTable();
      const result = await psCommand.create!({
        ...t.deps,
        listJobs: async () => [
          {
            jobId: "pty-1-4242",
            pid: 4242,
            status: "running",
            startedAt: now,
            command: "bun run dev",
          },
          {
            jobId: "pty-1-9999",
            pid: 9999,
            status: "exited",
            startedAt: now - 65_000,
            finishedAt: now - 5_000,
            log: "/tmp/pty.log",
          },
        ] as any,
      })({} as any);
      expect(result.success).toBe(true);
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0]!.rows).toHaveLength(1);
      expect(t.calls[0]!.rows[0]![1]).toBe("pty-1-4242");
      expect(t.calls[0]!.rows.some((row) => row[1] === "pty-1-9999")).toBe(false);
      expect(result.data).toHaveLength(1);
      expect(result.data[0]!.jobId).toBe("pty-1-4242");
    } finally {
      Date.now = originalNow;
    }
  });

  it("lists every job in registry order with --all", async () => {
    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const t = captureTable();
      const result = await psCommand.create!({
        ...t.deps,
        listJobs: async () => [
          {
            jobId: "pty-1-9999",
            pid: 9999,
            status: "exited",
            startedAt: now - 65_000,
            finishedAt: now - 5_000,
            log: "/tmp/pty.log",
          },
          {
            jobId: "pty-1-4242",
            pid: 4242,
            status: "running",
            startedAt: now,
            command: "bun run dev",
          },
        ] as any,
      })({ all: true } as any);
      expect(result.success).toBe(true);
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0]!.rows.map((row) => row[1])).toEqual(["pty-1-9999", "pty-1-4242"]);
      expect(result.data).toHaveLength(2);
      expect(result.data.map((job: any) => job.jobId)).toEqual(["pty-1-9999", "pty-1-4242"]);
    } finally {
      Date.now = originalNow;
    }
  });

  describe("--filter-project", () => {
    const jobs = [
      { jobId: "pty-a", pid: 1, status: "running", cwd: "/w/use-code-cli" },
      { jobId: "pty-b", pid: 2, status: "running", cwd: "/w/Other-Repo" },
      { jobId: "pty-c", pid: 3, status: "exited", cwd: "/w/use-code-cli" },
      { jobId: "pty-d", pid: 4, status: "exited", cwd: "/w/elsewhere" },
      { jobId: "pty-e", pid: 5, status: "running" },
    ] as any;
    const ids = async (args: Record<string, unknown>) => {
      const result = (await psCommand.create!({ listJobs: async () => jobs, isJsonMode: () => true } as any)(args as any)) as any;
      return (result.data as any[]).map((j) => j.jobId);
    };

    it("keeps running jobs whose cwd folder contains a term, case-insensitively", async () => {
      expect(await ids({ "filter-project": "USE-CODE" })).toEqual(["pty-a"]);
    });

    it("ORs comma-separated terms", async () => {
      expect(await ids({ "filter-project": "use-code-cli, other" })).toEqual(["pty-a", "pty-b"]);
    });

    it("composes with --all: exited jobs from matching folders only", async () => {
      expect(await ids({ all: true, "filter-project": "use-code-cli" })).toEqual(["pty-a", "pty-c"]);
    });

    it("leaves out jobs with no recorded cwd", async () => {
      expect(await ids({ all: true, "filter-project": "e" })).not.toContain("pty-e");
    });

    it("passed bare, filters to the current folder name", () => {
      const parsed = psCommand.inputSchema!.parse({ "filter-project": true }) as any;
      expect(parsed["filter-project"]).toBe(process.cwd());
    });

    it("without the flag, lists every running job as before", async () => {
      expect(await ids({})).toEqual(["pty-a", "pty-b", "pty-e"]);
    });

    it("filters the table rows too", async () => {
      const { deps, calls } = captureTable({ listJobs: async () => jobs });
      await psCommand.create!(deps as any)({ "filter-project": "other" } as any);
      expect(calls[0]!.rows.map((r) => r[1])).toEqual(["pty-b"]);
    });

    it("is rejected with a 400 for <jobId>, --attach and --stop", async () => {
      for (const args of [{ target: "pty-a" }, { target: "pty-a", stop: true }, { target: "pty-a", attach: true }]) {
        const result = (await psCommand.create!({ listJobs: async () => jobs } as any)({ ...args, "filter-project": "x" } as any)) as any;
        expect(result.success).toBe(false);
        expect(result.data.statusCode).toBe(400);
      }
    });
  });

  it("returns data without rendering a table in JSON mode", async () => {
    const t = captureTable({ isJsonMode: () => true });
    const result = await psCommand.create!({
      ...t.deps,
      listJobs: async () => [
        { jobId: "pty-1-4242", pid: 4242, status: "running" },
        { jobId: "pty-1-9999", pid: 9999, status: "exited" },
      ] as any,
    })({ all: true } as any);
    expect(result.success).toBe(true);
    expect(t.calls).toHaveLength(0);
    expect(result.data).toHaveLength(2);
    expect(result.data.map((job: any) => job.jobId)).toEqual(["pty-1-4242", "pty-1-9999"]);
  });

  it("renders headers with no rows when no jobs exist and uses (no command) fallback", async () => {
    const empty = captureTable();
    const emptyResult = await psCommand.create!({
      ...empty.deps,
      listJobs: async () => [] as any,
    })({} as any);
    expect(emptyResult.success).toBe(true);
    expect(empty.calls).toHaveLength(1);
    expect(empty.calls[0]!.headers).toEqual(["PID", "JOB", "STAT", "ELAPSED", "COMMAND"]);
    expect(empty.calls[0]!.rows).toEqual([]);
    expect(Array.isArray(emptyResult.data)).toBe(true);
    expect(emptyResult.data).toEqual([]);

    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const t = captureTable();
      const fallback = await psCommand.create!({
        ...t.deps,
        listJobs: async () => [{
          jobId: "pty-1-1",
          pid: 1,
          status: "running",
          startedAt: now,
        }] as any,
      })({} as any);
      expect(fallback.success).toBe(true);
      expect(t.calls[0]!.rows[0]![4]).toBe("(no command)");
    } finally {
      Date.now = originalNow;
    }
  });

  it("shows detail for a specific jobId without --attach/--stop", async () => {
    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const result = await psCommand.create!({
        listJobs: async () => [{
          jobId: "pty-1-4242",
          pid: 4242,
          status: "running",
          startedAt: now - 754_000,
          cwd: "/Volumes/GoldenSnake/git/use-code-cli",
          command: "bash -lic 'claude'",
          log: "/Users/hill/.use-code-cli/pty-logs/pty-1-4242.log",
          controlPath: "/Users/hill/.use-code-cli/pty-control/pty-1-4242.sock",
          owner: "cli",
          live: true,
          approvable: true,
        }] as any,
      })({ target: "pty-1-4242" } as any);
      expect(result.success).toBe(true);
      expect(result.message).toContain("JOB      pty-1-4242");
      expect(result.message).toContain("PID      4242");
      expect(result.message).toContain("STATE    R");
      expect(result.message).toContain("STATUS   running");
      expect(result.message).toContain("ELAPSED  00:12:34");
      expect(result.message).toContain("EXIT     -");
      expect(result.message).toContain("CWD      /Volumes/GoldenSnake/git/use-code-cli");
      expect(result.message).toContain("COMMAND  bash -lic 'claude'");
      expect(result.message).toContain("LOG      /Users/hill/.use-code-cli/pty-logs/pty-1-4242.log");
      expect(result.message).toContain("CONTROL  /Users/hill/.use-code-cli/pty-control/pty-1-4242.sock");
      expect(result.message).toContain("OWNER    cli");
      expect(Array.isArray(result.data)).toBe(false);
      expect((result.data as any).jobId).toBe("pty-1-4242");
      expect((result.data as any).state).toBe("R");
      expect((result.data as any).elapsed).toBe("00:12:34");
    } finally {
      Date.now = originalNow;
    }
  });

  it("labels a legacy job without an owner field as server-owned", async () => {
    const result = await psCommand.create!({
      listJobs: async () => [{
        jobId: "pty-legacy-1",
        pid: 4243,
        status: "exited",
        startedAt: Date.now() - 1000,
        live: false,
      }] as any,
    })({ target: "pty-legacy-1" } as any);
    expect(result.message).toContain("OWNER    server (legacy)");
  });

  it("shows the exit code for an exited job detail", async () => {
    const now = Date.parse("2026-12-01T08:00:00.000Z");
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const result = await psCommand.create!({
        listJobs: async () => [{
          jobId: "pty-1-4242",
          pid: 4242,
          status: "exited",
          startedAt: now - 754_000,
          finishedAt: now - 4_000,
          exitCode: 0,
        }] as any,
      })({ target: "pty-1-4242" } as any);
      expect(result.success).toBe(true);
      expect(result.message).toContain("STATE    Z");
      expect(result.message).toContain("STATUS   exited");
      expect(result.message).toContain("EXIT     0");
      expect((result.data as any).exitCode).toBe(0);
    } finally {
      Date.now = originalNow;
    }
  });

  it("returns 404 for unknown job detail", async () => {
    const result = await psCommand.create!({ listJobs: async () => [] as any })({ target: "pty-nope" } as any);
    expect(result.success).toBe(false);
    expect(result.data?.statusCode).toBe(404);
    expect(result.message).toContain("Unknown job");
  });

  it("requires a job id for --stop", async () => {
    const result = await psCommand.create!({})({ stop: true } as any);
    expect(result.success).toBe(false);
    expect(result.message).toBe("jobId required for --stop");
    expect(result.data?.statusCode).toBe(400);
  });

  it("stops a live job with SIGTERM", async () => {
    let alive = true;
    const signals: Array<NodeJS.Signals | 0> = [];
    const result = await psCommand.create!({
      listJobs: async () => [fakeJob("pty-1-4242", true)],
      kill: (pid, signal) => {
        expect(pid).toBe(4242);
        signals.push(signal);
        if (signal === "SIGTERM") alive = false;
        if (signal === 0 && !alive) throw new Error("gone");
      },
      sleep: () => {},
    })({ target: "pty-1-4242", stop: true } as any);
    expect(result.success).toBe(true);
    expect(result.message).toBe("Stopped job pty-1-4242 (pid 4242).");
    expect(signals).toContain("SIGCONT");
    expect(signals).toContain("SIGTERM");
    expect(signals).not.toContain("SIGKILL");
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const signals: Array<NodeJS.Signals | 0> = [];
    const result = await psCommand.create!({
      listJobs: async () => [fakeJob("pty-1-4242", true)],
      kill: (_pid, signal) => { signals.push(signal); },
      sleep: () => {},
    })({ target: "pty-1-4242", stop: true } as any);
    expect(result.success).toBe(true);
    expect(signals).toContain("SIGKILL");
  });

  it("reports unknown and already-exited jobs", async () => {
    const missing = await psCommand.create!({
      listJobs: async () => [] as any,
    })({ target: "pty-999999-999", stop: true } as any);
    expect(missing.success).toBe(false);
    expect(missing.data?.statusCode).toBe(404);

    const exited = await psCommand.create!({
      listJobs: async () => [fakeJob("pty-1-4242", false)],
    })({ target: "pty-1-4242", stop: true } as any);
    expect(exited.success).toBe(false);
    expect(exited.data?.statusCode).toBe(409);
  });

  describe("--attach", () => {
    it("renders the current screen, forwards keystrokes, and detaches without stopping the job", async () => {
      const killCalls: string[] = [];
      const t = attachDeps({
        kill: (_pid: number, signal: string) => { killCalls.push(signal); },
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.screens).toEqual(["screen-1"]);
      expect(t.stdin.modes).toEqual([true]);

      t.stdin.emit("data", Buffer.from("q\r"));
      await settle();
      expect(t.inputs).toEqual(["q\r"]);
      expect(t.screens).toEqual(["screen-1", "screen-1"]);

      t.detach();
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.message).toBe("Detached from job pty-1-4242.");
      expect(result.data?.statusCode).toBe(200);
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.inputs.filter((value) => value === "\u001d")).toHaveLength(1);
      expect(killCalls).toEqual([]);
      expect(t.stdin.count("data")).toBe(0);
      expect(t.cleared()).toBe(1);
    });

    it("refreshes the screen on the poll interval", async () => {
      let n = 0;
      const t = attachDeps({ readScreen: async () => `screen-${++n}` });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.screens).toEqual(["screen-1"]);

      t.poll();
      await settle();
      expect(t.screens).toEqual(["screen-1", "screen-2"]);

      t.detach();
      await pending;
    });

    it("exits cleanly and restores the terminal when the job exits", async () => {
      let reads = 0;
      let checks = 0;
      const t = attachDeps({
        readScreen: async () => (++reads === 1 ? "screen-1" : null),
        getControlTarget: async () => ({
          pid: 4242,
          controlPath: "/tmp/pty.sock",
          approvable: ++checks === 1,
        }),
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.screens).toEqual(["screen-1"]);

      t.poll();
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.message).toBe("Job pty-1-4242 has exited.");
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.cleared()).toBe(1);
      expect(t.signals.count("SIGINT")).toBe(0);
    });

    it("fails on a transient screen read error while the job is still live", async () => {
      let reads = 0;
      const t = attachDeps({
        readScreen: async () => (++reads === 1 ? "screen-1" : null),
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();

      t.poll();
      const result = await pending;
      expect(result.success).toBe(false);
      expect(result.message).toBe("PTY screen unavailable");
      expect(result.data?.statusCode).toBe(504);
      expect(t.stdin.modes).toEqual([true, false]);
    });

    it("restores the terminal on SIGINT and SIGTERM", async () => {
      for (const signal of ["SIGINT", "SIGTERM"]) {
        const t = attachDeps();
        const pending = psCommand.create!(t.deps)({
          target: "pty-1-4242",
          attach: true,
        } as any);
        await settle();

        t.signals.emit(signal);
        const result = await pending;
        expect(result.success).toBe(true);
        expect(result.message).toBe(`Detached on ${signal}.`);
        expect(t.stdin.modes).toEqual([true, false]);
        expect(t.signals.count(signal)).toBe(0);
        expect(t.cleared()).toBe(1);
      }
    });

    it("rejects non-TTY stdin, missing jobId, missing jobs, and exited jobs", async () => {
      const noTty = attachDeps({ tty: false });
      const noTtyResult = await psCommand.create!(noTty.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(noTtyResult.success).toBe(false);
      expect(noTtyResult.message).toBe("--attach requires an interactive TTY on stdin");
      expect(noTtyResult.data?.statusCode).toBe(400);
      expect(noTty.stdin.modes).toEqual([]);

      const noId = attachDeps();
      const noIdResult = await psCommand.create!(noId.deps)({ attach: true } as any);
      expect(noIdResult.success).toBe(false);
      expect(noIdResult.message).toBe("jobId required for --attach");
      expect(noIdResult.data?.statusCode).toBe(400);

      const missing = attachDeps({ getControlTarget: async () => undefined });
      const missingResult = await psCommand.create!(missing.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(missingResult.success).toBe(false);
      expect(missingResult.data?.statusCode).toBe(404);

      const exited = attachDeps({
        getControlTarget: async () => ({
          pid: 4242,
          controlPath: "/tmp/pty.sock",
          approvable: false,
        }),
      });
      const exitedResult = await psCommand.create!(exited.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(exitedResult.success).toBe(false);
      expect(exitedResult.message).toBe("Job pty-1-4242 is already exited.");
      expect(exitedResult.data?.statusCode).toBe(409);
    });

    describe("by session name", () => {
      const knownJob = (jobId: string) =>
        jobId === "pty-1-15736" ? { pid: 15736, controlPath: "/tmp/pty.sock", approvable: true } : undefined;
      const session = { name: "my-session", sessionId: "s-1", pid: 15920, cwd: "/w", online: true };

      it("attaches by job id without resolving a session", async () => {
        const looked: string[] = [];
        const t = attachDeps({
          getControlTarget: async (jobId: string) => knownJob(jobId),
          findPtyLaunchForSession: async (handle: string) => { looked.push(handle); return { error: "unused" }; },
        });
        const pending = psCommand.create!(t.deps)({ target: "pty-1-15736", attach: true } as any);
        await settle();
        t.detach();
        const result = await pending;
        expect(result.message).toBe("Detached from job pty-1-15736.");
        expect(looked).toEqual([]);
      });

      it("reports an unknown job id without resolving a session", async () => {
        const looked: string[] = [];
        const t = attachDeps({
          getControlTarget: async (jobId: string) => knownJob(jobId),
          findPtyLaunchForSession: async (handle: string) => { looked.push(handle); return { error: "unused" }; },
        });
        const result = await psCommand.create!(t.deps)({ target: "pty-9-1", attach: true } as any);
        expect(result.message).toBe("Unknown job: pty-9-1");
        expect(result.data?.statusCode).toBe(404);
        expect(looked).toEqual([]);
      });

      it("resolves a session name to its pty job and attaches to it", async () => {
        const asked: string[] = [];
        const t = attachDeps({
          getControlTarget: async (jobId: string) => { asked.push(jobId); return knownJob(jobId); },
          findPtyLaunchForSession: async (handle: string) =>
            handle === "my-session" ? { session, pty: { pid: 15736, jobId: "pty-1-15736" } } : { error: "no match" },
        });
        const pending = psCommand.create!(t.deps)({ target: "my-session", attach: true } as any);
        await settle();
        t.detach();
        const result = await pending;
        expect(asked).toEqual(["my-session", "pty-1-15736"]);
        expect(result.success).toBe(true);
        expect(result.message).toBe("Detached from job pty-1-15736.");
        expect(result.data?.jobId).toBe("pty-1-15736");
      });

      it.each([
        ["is not in a pty job", async () => ({ session }), "Session my-session is not running in a pty job."],
        ["is ambiguous", async () => ({ error: '"my-session" is ambiguous; use a full name or sessionId:' }), '"my-session" is ambiguous; use a full name or sessionId:'],
        ["lookup throws", async () => { throw new Error("sessions unreadable"); }, "sessions unreadable"],
      ])("returns 404 with the reason when the session %s", async (_label, lookup, message) => {
        const t = attachDeps({
          getControlTarget: async (jobId: string) => knownJob(jobId),
          findPtyLaunchForSession: lookup,
        });
        const result = await psCommand.create!(t.deps)({ target: "my-session", attach: true } as any);
        expect(result.success).toBe(false);
        expect(result.message).toBe(message);
        expect(result.data?.statusCode).toBe(404);
      });
    });

    it("rejects attach combined with stop and normalizes nested project ps to top-level ps", async () => {
      const conflict = await psCommand.create!({})({
        target: "pty-1-4242",
        attach: true,
        stop: true,
      } as any);
      expect(conflict.success).toBe(false);
      expect(conflict.message).toBe("--attach and --stop cannot be combined");
      expect(conflict.data?.statusCode).toBe(400);

      const { argv } = await normalizeCliArgv([
        "project",
        "ps",
        "pty-1-4242",
        "--attach",
      ]);
      expect(argv).toEqual(["ps", "pty-1-4242", "--attach"]);
    });

    it("streams ANSI bytes with cursor deltas and reset-on-stale", async () => {
      const t = rawAttachDeps([streamFrame(7, "init\x1b[31m")]);
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.resizeCalls).toEqual([{ cols: 100, rows: 30 }]);
      expect(t.events[0]).toBe("resize 100x30");
      expect(t.outputText()).toBe("init\x1b[31m");
      expect(t.cursors).toEqual([0]);
      expect(t.subscribedCursor()).toBe(7);
      expect(t.pollStarts()).toBe(0);

      t.pushFrame(12, "red\x1b[0m");
      await settle();
      expect(t.outputText()).toBe("init\x1b[31mred\x1b[0m");

      t.pushFrame(20, "resync", true);
      await settle();
      expect(t.outputText()).toBe(
        `init\x1b[31mred\x1b[0m${PTY_STREAM_RESET_FRAME}resync`,
      );
      expect(t.pollStarts()).toBe(0);
      expect(t.signals.count("SIGWINCH")).toBe(1);

      t.detach();
      await pending;
      expect(t.signals.count("SIGWINCH")).toBe(0);
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.closes()).toBe(1);
    });

    it("forwards SIGWINCH size changes and removes the listener", async () => {
      const t = rawAttachDeps([streamFrame(1, "x")]);
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();

      t.setSize(120, 40);
      t.signals.emit("SIGWINCH");
      await settle();
      expect(t.resizeCalls).toEqual([
        { cols: 100, rows: 30 },
        { cols: 120, rows: 40 },
      ]);

      t.detach();
      await pending;
      expect(t.signals.count("SIGWINCH")).toBe(0);
      expect(t.closes()).toBe(1);
    });

    it("forwards a single Ctrl-] and detaches only on a double tap", async () => {
      let time = 1000;
      const t = attachDeps({ now: () => time });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();

      t.stdin.emit("data", Buffer.from([0x1d]));
      await settle();
      time = 1500;
      t.stdin.emit("data", Buffer.from([0x1d]));
      await settle();
      expect(t.inputs.filter((value) => value === "\u001d")).toHaveLength(2);

      time = 1600;
      t.stdin.emit("data", Buffer.from([0x1d]));
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.message).toBe("Detached from job pty-1-4242.");
      expect(t.inputs.filter((value) => value === "\u001d")).toHaveLength(2);
    });

    it("reports stream and resize failures before entering raw mode", async () => {
      const streamError = attachDeps({
        readStream: async () => ({
          kind: "error",
          message: "PTY control socket error",
          statusCode: 504,
        }),
      });
      const streamResult = await psCommand.create!(streamError.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(streamResult.success).toBe(false);
      expect(streamResult.message).toBe("PTY control socket error");
      expect(streamResult.data?.statusCode).toBe(504);
      expect(streamError.stdin.modes).toEqual([]);

      const resizeError = rawAttachDeps([streamFrame(1, "x")], {
        resizeTerminal: async () => ({
          ok: false,
          statusCode: 501,
          message: "runtime cannot resize this PTY",
        }),
      });
      const resizeResult = await psCommand.create!(resizeError.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(resizeResult.success).toBe(false);
      expect(resizeResult.message).toBe("runtime cannot resize this PTY");
      expect(resizeResult.data?.statusCode).toBe(501);
      expect(resizeError.stdin.modes).toEqual([]);
    });

    it("exits cleanly when a subscribe error finds an exited job", async () => {
      let checks = 0;
      const t = rawAttachDeps([streamFrame(2, "x")], {
        getControlTarget: async () => ({
          pid: 4242,
          controlPath: "/tmp/pty.sock",
          approvable: ++checks === 1,
        }),
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.outputText()).toBe("x");

      t.pushError("PTY control socket error", 500);
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.message).toBe("Job pty-1-4242 has exited.");
      expect(result.data?.statusCode).toBe(200);
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.pollStarts()).toBe(0);
      expect(t.cleared()).toBe(0);
      expect(t.closes()).toBe(1);
      expect(t.stdin.count("data")).toBe(0);
      expect(t.signals.count("SIGWINCH")).toBe(0);
    });

    it("preserves the subscribe error when the job is still live", async () => {
      const t = rawAttachDeps([streamFrame(2, "x")]);
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.outputText()).toBe("x");

      t.pushError("PTY control socket error", 500);
      const result = await pending;
      expect(result.success).toBe(false);
      expect(result.message).toBe("PTY control socket error");
      expect(result.data?.statusCode).toBe(500);
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.pollStarts()).toBe(0);
      expect(t.closes()).toBe(1);
      expect(t.signals.count("SIGWINCH")).toBe(0);
    });

    it("reports a subscription close on a live job as an error", async () => {
      const t = rawAttachDeps([streamFrame(1, "x")]);
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();

      t.pushClose();
      const result = await pending;
      expect(result.success).toBe(false);
      expect(result.message).toBe("PTY stream subscription closed");
      expect(result.data?.statusCode).toBe(500);
      expect(t.closes()).toBe(1);
      expect(t.pollStarts()).toBe(0);
    });

    it("exits cleanly when resize finds an exited job", async () => {
      let checks = 0;
      const t = rawAttachDeps([streamFrame(1, "x")], {
        resizeTerminal: async () => ({
          ok: false,
          statusCode: 500,
          message: "PTY control socket error",
        }),
        getControlTarget: async () => ({
          pid: 4242,
          controlPath: "/tmp/pty.sock",
          approvable: ++checks === 1,
        }),
      });
      const result = await psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(result.success).toBe(true);
      expect(result.message).toBe("Job pty-1-4242 has exited.");
      expect(t.stdin.modes).toEqual([]);
      expect(t.cursors).toEqual([0]);
    });

    it("closes a subscription that reports unsupported synchronously", async () => {
      let closes = 0;
      let unsupported = false;
      const t = rawAttachDeps([streamFrame(3, "raw")], {
        subscribeStream: (_path: string, _cursor: number, onEvent: (event: any) => void) => {
          unsupported = true;
          onEvent({ kind: "unsupported" });
          return { close: () => { closes++; } };
        },
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(unsupported).toBe(true);
      expect(t.outputText()).toBe("raw");
      expect(t.screens).toEqual(["screen-1"]);
      expect(t.pollStarts()).toBe(1);
      expect(closes).toBe(1);

      t.detach();
      await pending;
      expect(t.signals.count("SIGWINCH")).toBe(0);
    });

    it("exits cleanly before raw mode when the probe error finds an exited job", async () => {
      let checks = 0;
      const t = attachDeps({
        readStream: async () => ({
          kind: "error",
          message: "PTY control socket error",
          statusCode: 500,
        }),
        getControlTarget: async () => ({
          pid: 4242,
          controlPath: "/tmp/pty.sock",
          approvable: ++checks === 1,
        }),
      });
      const result = await psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      expect(result.success).toBe(true);
      expect(result.message).toBe("Job pty-1-4242 has exited.");
      expect(result.data?.statusCode).toBe(200);
      expect(t.stdin.modes).toEqual([]);
      expect(t.stdin.count("data")).toBe(0);
      expect(t.cleared()).toBe(0);
    });

    it("falls back to snapshot polling if subscribe is unsupported mid-session", async () => {
      let handleClosed = false;
      let closes = 0;
      const t = rawAttachDeps([streamFrame(3, "raw")], {
        subscribeStream: (_path: string, _cursor: number, onEvent: (event: any) => void) => {
          queueMicrotask(() => onEvent({ kind: "unsupported" }));
          return {
            close: () => {
              if (handleClosed) return;
              handleClosed = true;
              closes++;
            },
          };
        },
      });
      const pending = psCommand.create!(t.deps)({
        target: "pty-1-4242",
        attach: true,
      } as any);
      await settle();
      expect(t.outputText()).toBe("raw");
      expect(t.screens).toEqual(["screen-1"]);
      expect(t.pollStarts()).toBe(1);

      t.poll();
      await settle();
      expect(t.screens).toHaveLength(2);

      t.detach();
      await pending;
      expect(t.stdin.modes).toEqual([true, false]);
      expect(t.cleared()).toBe(1);
      expect(closes).toBe(1);
    });
  });
});
