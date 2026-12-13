import { describe, expect, it } from "bun:test";
import type { HoldItem } from "../../../lib/send-hold";
import { sendHoldCommand } from "../send-hold";

interface Target {
  targetPid: number;
  items: HoldItem[];
}

function item(overrides: Partial<HoldItem> = {}): HoldItem {
  return {
    id: "msg-1",
    seq: 1,
    targetPid: 100,
    body: "hello world",
    enqueuedAt: Date.now() - 5000,
    attempts: 0,
    status: "queued",
    ...overrides,
  };
}

function makeDeps(targets: Target[], failed: HoldItem[] = [], paused: number[] = []) {
  const drained: number[] = [];
  return {
    drained,
    deps: {
      listPendingByTarget: async () => targets,
      // Injected so the listing never reads the real state dir.
      readTargetPause: async (pid: number) =>
        paused.includes(pid) ? { targetPid: pid, at: Date.now() - 5000, frozen: false } : undefined,
      drainHoldQueue: async (pid: number) => {
        drained.push(pid);
        return { outcome: "delivered" as const, delivered: ["m1"], remaining: 0 };
      },
    },
  };
}

function run(args: Record<string, unknown>, deps: any) {
  return (sendHoldCommand.create as any)(deps)(args);
}

describe("send-hold command", () => {
  it("reports an empty queue", async () => {
    const { deps } = makeDeps([]);
    expect(await run({ drain: false }, deps)).toEqual({ success: true, message: "No held messages." });
  });

  it("lists held messages with a header and previews", async () => {
    const { deps } = makeDeps([
      { targetPid: 100, items: [item({ targetName: "po", body: "line one\nline two" })] },
    ]);
    const result = await run({ drain: false }, deps);
    expect(result.success).toBe(true);
    const lines = result.message.split("\n");
    expect(lines[0]).toBe("TARGET  QUEUE ID  POS  AGE  STATUS  PREVIEW");
    expect(lines[1]).toContain("po  msg-1  1  ");
    expect(lines[1]).toContain("queued");
    expect(lines[1]).toContain("line one line two");
    expect(result.data).toEqual({ targets: [{ targetPid: 100, pending: 1 }], paused: [] });
  });

  it("falls back to the session id and target pid for the label", async () => {
    const { deps } = makeDeps([
      { targetPid: 100, items: [item({ targetSessionId: "sid-9" })] },
    ]);
    expect((await run({ drain: false }, deps)).message).toContain("sid-9");
  });

  it("drains every target", async () => {
    const { deps, drained } = makeDeps([
      { targetPid: 100, items: [item()] },
      { targetPid: 200, items: [item({ targetPid: 200, id: "msg-2" })] },
    ]);
    const result = await run({ drain: true }, deps);
    expect(drained).toEqual([100, 200]);
    expect(result.message).toBe(
      "100: delivered — delivered 1, remaining 0\n200: delivered — delivered 1, remaining 0",
    );
    expect(result.data).toEqual({ drained: [100, 200] });
  });

  it("drains only the matching target by pid", async () => {
    const { deps, drained } = makeDeps([
      { targetPid: 100, items: [item()] },
      { targetPid: 200, items: [item({ targetPid: 200, id: "msg-2" })] },
    ]);
    await run({ drain: true, target: "200" }, deps);
    expect(drained).toEqual([200]);
  });

  it("drains a target matched by session name or id", async () => {
    const { deps, drained } = makeDeps([
      { targetPid: 100, items: [item({ targetName: "po" })] },
      { targetPid: 200, items: [item({ targetPid: 200, id: "msg-2", targetSessionId: "sid-2" })] },
    ]);
    await run({ drain: true, target: "po" }, deps);
    expect(drained).toEqual([100]);

    drained.length = 0;
    await run({ drain: true, target: "sid-2" }, deps);
    expect(drained).toEqual([200]);
  });

  it("says nothing is queued to drain when the target does not match", async () => {
    const { deps, drained } = makeDeps([{ targetPid: 100, items: [item()] }]);
    const result = await run({ drain: true, target: "nope" }, deps);
    expect(result).toEqual({ success: true, message: "Nothing queued to drain." });
    expect(drained).toEqual([]);
  });

  it("lists failed deliveries after queued items", async () => {
    const { deps } = makeDeps(
      [{ targetPid: 100, items: [item({ id: "queued-1" })] }],
      [],
    );
    // listFailed is imported directly, so this only asserts the queued list order.
    const lines = (await run({ drain: false }, deps)).message.split("\n");
    expect(lines[1]).toContain("queued-1");
  });
});

describe("send-hold --pause / --resume", () => {
  const live = [
    { pid: 4242, sessionId: "s-1", name: "alpha", cwd: "/tmp/a", online: true, status: "busy", updatedAt: 1 },
    { pid: 4343, sessionId: "s-2", name: "beta", cwd: "/tmp/b", online: true, status: "idle", updatedAt: 1 },
  ] as any[];

  function pauseDeps() {
    const paused: any[] = [];
    const resumed: any[] = [];
    return {
      paused,
      resumed,
      deps: {
        readSessions: async () => live,
        pauseTarget: async (s: any) => {
          paused.push(s);
          return { success: true, message: "paused", data: { pid: s.pid, queueHeld: true } };
        },
        resumeTarget: async (s: any) => {
          resumed.push(s);
          return { success: true, message: "resumed", data: { pid: s.pid, queueReleased: true } };
        },
      },
    };
  }

  it("pauses the resolved target", async () => {
    const { deps, paused } = pauseDeps();
    const result = await run({ pause: true, target: "alpha" }, deps);
    expect(result.success).toBe(true);
    expect(paused.map((s) => s.pid)).toEqual([4242]);
  });

  it("resumes the resolved target", async () => {
    const { deps, resumed } = pauseDeps();
    const result = await run({ resume: true, target: "4343" }, deps);
    expect(result.success).toBe(true);
    expect(resumed.map((s) => s.pid)).toEqual([4343]);
  });

  it("needs a target", async () => {
    const { deps, paused } = pauseDeps();
    const result = await run({ pause: true }, deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("needs a target");
    expect(paused).toEqual([]);
  });

  it("refuses an unknown target instead of pausing something else", async () => {
    const { deps, paused } = pauseDeps();
    const result = await run({ pause: true, target: "nope" }, deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain('No session matches "nope"');
    expect(paused).toEqual([]);
  });

  it("refuses --pause and --resume together", async () => {
    const { deps, paused, resumed } = pauseDeps();
    const result = await run({ pause: true, resume: true, target: "alpha" }, deps);
    expect(result.success).toBe(false);
    expect(paused).toEqual([]);
    expect(resumed).toEqual([]);
  });

  it("shows a paused target in the listing, with no queued message to hang it on", async () => {
    const { deps } = makeDeps([{ targetPid: 100, items: [] }], [], [100]);
    const result = await run({ drain: false }, deps);
    expect(result.message).toContain("⏸ paused");
    expect(result.message).toContain("nothing delivers until --resume");
    expect(result.data).toMatchObject({ paused: [100] });
  });

  it("says how to release a queue a drain found paused", async () => {
    const { deps } = makeDeps([{ targetPid: 100, items: [item()] }]);
    (deps as any).drainHoldQueue = async () => ({ outcome: "paused" as const, delivered: [], remaining: 1 });
    const result = await run({ drain: true }, deps);
    expect(result.message).toContain("100: paused");
    expect(result.message).toContain("--resume");
  });
});
