import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getScreen,
  getScreenRenderCountForTests,
  getTerminalLoadCountForTests,
  registerJob,
  resetTerminalLoadCountForTests,
  setBunSpawnForTests,
  setTerminalConstructorForTests,
  spawnPty,
} from "../../../lib/pty";
import { ptyScreenCommand } from "../pty-screen";

const testHome = mkdtempSync(join(tmpdir(), "pty-screen-command-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterEach(() => {
  setBunSpawnForTests(undefined);
  setTerminalConstructorForTests(undefined);
});

afterAll(() => {
  setBunSpawnForTests(undefined);
  setTerminalConstructorForTests(undefined);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

type FakeProc = {
  pid: number;
  exitCode: number | null;
  exited: Promise<number>;
  terminal?: { write: (data: string) => void; unref?: () => void };
  kill: () => void;
  unref: () => void;
  _resolveExit: (code: number) => void;
  _emit: (data: Uint8Array) => void;
};

let nextFakePid = 95000;
function makeFakeProc(): FakeProc {
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
  let onData: ((t: unknown, data: Uint8Array) => void) | undefined;
  const proc: FakeProc = {
    pid: ++nextFakePid,
    exitCode: null,
    exited,
    terminal: { write(_d: string) {}, unref() {} },
    kill() { if (proc.exitCode === null) { proc.exitCode = 1; resolveExit(1); } },
    unref() {},
    _resolveExit(code: number) { if (proc.exitCode === null) { proc.exitCode = code; resolveExit(code); } },
    _emit(data: Uint8Array) { onData?.(proc.terminal, data); },
  };
  (proc as any)._setOnData = (fn: (t: unknown, d: Uint8Array) => void) => { onData = fn; };
  return proc;
}

function installFakeSpawn(getProc: (argv: string[], options: any) => FakeProc): FakeProc[] {
  const procs: FakeProc[] = [];
  setBunSpawnForTests((argv: string[], options: any) => {
    const proc = getProc(argv, options);
    procs.push(proc);
    (proc as any)._setOnData?.(options?.terminal?.data);
    return proc;
  });
  return procs;
}

function makeFakeTerminal() {
  let content = "";
  let disposed = false;
  const term = {
    cols: 120,
    rows: 40,
    buffer: {
      active: {
        viewportY: 0,
        getLine: (y: number) => {
          const lines = content.replace(/\r\n/g, "\n").split("\n");
          return { translateToString: () => lines[y] ?? "" };
        },
      },
    },
    write(data: Uint8Array | string, cb?: () => void) {
      content += typeof data === "string" ? data : new TextDecoder().decode(data);
      cb?.();
    },
    dispose() { disposed = true; },
    get _disposed() { return disposed; },
    get _content() { return content; },
  };
  return term;
}

function installFakeTerminal(factory?: () => ReturnType<typeof makeFakeTerminal>) {
  const terms: ReturnType<typeof makeFakeTerminal>[] = [];
  const Ctor = function (this: any) {
    const t = (factory ?? makeFakeTerminal)();
    terms.push(t);
    return t;
  } as any;
  setTerminalConstructorForTests(Ctor);
  return terms;
}

describe("pty-screen", () => {
  it("prints the current screen for a live job and logs it", async () => {
    installFakeTerminal();
    const procs = installFakeSpawn(() => makeFakeProc());
    const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["fake"] });
    const jobId = await registerJob(proc);
    procs[0]!._emit(new TextEncoder().encode("screen-ready\r\n"));

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      const result = await ptyScreenCommand.execute({ jobId } as any);
      expect(result.success).toBe(true);
      expect(result.data?.statusCode).toBe(200);
      expect(result.data?.screen).toContain("screen-ready");
      expect(lines.join("\n")).toContain("screen-ready");
    } finally {
      console.log = originalLog;
      procs[0]!._resolveExit(0);
      await proc.exited;
    }
  });

  it("reads through control socket when the job is not local, asserting controlPath and output", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    let getScreenCalls = 0;
    let listJobsCalls = 0;
    let readScreenCalls = 0;
    try {
      const result = await ptyScreenCommand.create!({
        getScreen: async (jobId) => { getScreenCalls++; expect(jobId).toBe("pty-remote-1"); return null; },
        listJobs: async () => {
          listJobsCalls++;
          return [{ jobId: "pty-remote-1", controlPath: "/tmp/pty-remote.sock" }] as any;
        },
        readScreen: async (controlPath) => {
          readScreenCalls++;
          expect(controlPath).toBe("/tmp/pty-remote.sock");
          return "remote-screen";
        },
      })({ jobId: "pty-remote-1" } as any);
      expect(result.success).toBe(true);
      expect(result.data?.statusCode).toBe(200);
      expect(result.data?.screen).toBe("remote-screen");
      expect(lines.join("\n")).toBe("remote-screen");
      expect(getScreenCalls).toBe(1);
      expect(listJobsCalls).toBe(1);
      expect(readScreenCalls).toBe(1);
    } finally {
      console.log = originalLog;
    }
  });

  it("awaits the async local screen read before returning", async () => {
    const originalLog = console.log;
    console.log = () => {};
    let release!: (screen: string) => void;
    let getScreenCalls = 0;
    try {
      const resultPromise = ptyScreenCommand.create!({
        getScreen: (jobId) => {
          getScreenCalls++;
          expect(jobId).toBe("pty-async-1");
          return new Promise<string>((resolve) => { release = resolve; });
        },
        listJobs: async () => [],
        readScreen: async () => null,
      })({ jobId: "pty-async-1" } as any);

      let settled = false;
      void resultPromise.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(getScreenCalls).toBe(1);

      release("async-screen");
      const result = await resultPromise;
      expect(result.success).toBe(true);
      expect(result.data?.statusCode).toBe(200);
      expect(result.data?.screen).toBe("async-screen");
    } finally {
      console.log = originalLog;
    }
  });

  it("does not load Terminal until getScreen is called, then loads once", async () => {
    resetTerminalLoadCountForTests();
    const terms = installFakeTerminal();
    const procs = installFakeSpawn(() => makeFakeProc());
    const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["fake"] });
    const jobId = await registerJob(proc);

    // Data arrives before any screen request: must stay in replay buffer, no Terminal construction.
    procs[0]!._emit(new TextEncoder().encode("screen-ready\r\n"));
    expect(terms.length).toBe(0);
    expect(getTerminalLoadCountForTests()).toBe(0);

    const screen = getScreen(jobId);
    expect(terms.length).toBe(1);
    expect(screen).toContain("screen-ready");

    // Subsequent reads reuse the loaded terminal.
    expect(getScreen(jobId)).toContain("screen-ready");
    expect(terms.length).toBe(1);

    procs[0]!._resolveExit(0);
    await proc.exited;
  });

  it("renders screen only once until new PTY data arrives", async () => {
    installFakeTerminal();
    const procs = installFakeSpawn(() => makeFakeProc());
    const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["fake"] });
    const jobId = await registerJob(proc);
    procs[0]!._emit(new TextEncoder().encode("screen-ready\r\n"));

    const first = getScreen(jobId);
    expect(first).toContain("screen-ready");
    const firstRenderCount = getScreenRenderCountForTests(jobId);
    expect(firstRenderCount).toBeGreaterThan(0);

    getScreen(jobId);
    getScreen(jobId);
    expect(getScreenRenderCountForTests(jobId)).toBe(firstRenderCount);

    procs[0]!._resolveExit(0);
    await proc.exited;
  });

  it("invalidates cached screen and rerenders after new PTY data", async () => {
    installFakeTerminal();
    const procs = installFakeSpawn(() => makeFakeProc());
    const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["fake"] });
    const jobId = await registerJob(proc);

    procs[0]!._emit(new TextEncoder().encode("first-screen\r\n"));
    expect(getScreen(jobId)).toContain("first-screen");
    const rendersAfterFirst = getScreenRenderCountForTests(jobId);

    procs[0]!._emit(new TextEncoder().encode("second-screen\r\n"));
    const updated = getScreen(jobId);
    expect(updated).toContain("second-screen");
    expect(getScreenRenderCountForTests(jobId)).toBeGreaterThan(rendersAfterFirst);

    procs[0]!._resolveExit(0);
    await proc.exited;
  });

  it("returns 404 copy for a missing job", async () => {
    const result = await ptyScreenCommand.execute({ jobId: "pty-999999-999" } as any);
    expect(result.success).toBe(false);
    expect(result.message).toBe("No screen buffer for job pty-999999-999 (job missing or exited).");
    expect(result.data?.statusCode).toBe(404);
  });
});
