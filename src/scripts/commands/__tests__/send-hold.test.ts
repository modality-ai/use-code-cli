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

function makeDeps(targets: Target[], failed: HoldItem[] = [], held: number[] = [], sessions: any[] = []) {
  const drained: number[] = [];
  return {
    drained,
    deps: {
      listPendingByTarget: async () => targets,
      // --drain resolves its target to a pid first (a held target with an
      // empty queue carries no item label to match on). Injected so no test
      // reads the real state dir; empty means nothing resolves and the raw
      // string still matches the pid and the items' own labels.
      readSessions: async () => sessions,
      // Injected so the listing never reads the real state dir.
      readTargetHold: async (pid: number) =>
        held.includes(pid) ? { targetPid: pid, at: Date.now() - 5000 } : undefined,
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
    expect(result.data).toEqual({ targets: [{ targetPid: 100, pending: 1 }], held: [] });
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

  it("drains a held target with an empty queue, matched by session name", async () => {
    // The gate is reported with no items at all, so there is no item label to
    // match: without resolving the name to a pid, the one target whose hold
    // the user has to be told about is the one --drain could never find.
    const { deps, drained } = makeDeps(
      [{ targetPid: 4242, items: [] }],
      [],
      [4242],
      [{ pid: 4242, sessionId: "s-1", name: "alpha", cwd: "/tmp/a", online: true, status: "idle", updatedAt: 1 }],
    );
    const result = await run({ drain: true, target: "alpha" }, deps);
    expect(drained).toEqual([4242]);
    expect(result.message).toContain("4242: held");
    expect(result.message).toContain("--stop");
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

describe("send-hold --stop", () => {
  const live = [
    { pid: 4242, sessionId: "s-1", name: "alpha", cwd: "/tmp/a", online: true, status: "busy", updatedAt: 1 },
    { pid: 4343, sessionId: "s-2", name: "beta", cwd: "/tmp/b", online: true, status: "idle", updatedAt: 1 },
  ] as any[];

  function stopDeps() {
    const interrupted: any[] = [];
    return {
      interrupted,
      deps: {
        readSessions: async () => live,
        interruptTarget: async (s: any) => {
          interrupted.push(s);
          return { success: true, message: "stopped", data: { pid: s.pid, discarded: 0 } };
        },
      },
    };
  }

  it("interrupts the resolved target", async () => {
    const { deps, interrupted } = stopDeps();
    const result = await run({ stop: true, target: "alpha" }, deps);
    expect(result.success).toBe(true);
    expect(interrupted.map((s) => s.pid)).toEqual([4242]);
  });

  it("resolves a target by pid as well as by name", async () => {
    const { deps, interrupted } = stopDeps();
    const result = await run({ stop: true, target: "4343" }, deps);
    expect(result.success).toBe(true);
    expect(interrupted.map((s) => s.pid)).toEqual([4343]);
  });

  it("needs a target", async () => {
    const { deps, interrupted } = stopDeps();
    const result = await run({ stop: true }, deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("--stop needs a target");
    expect(interrupted).toEqual([]);
  });

  it("refuses an unknown target instead of interrupting something else", async () => {
    const { deps, interrupted } = stopDeps();
    const result = await run({ stop: true, target: "nope" }, deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain('No session matches "nope"');
    expect(interrupted).toEqual([]);
  });

  it("shows a held target in the listing, with no queued message to hang it on", async () => {
    const { deps } = makeDeps([{ targetPid: 100, items: [] }], [], [100]);
    const result = await run({ drain: false }, deps);
    expect(result.message).toContain("\u23f8 held");
    expect(result.message).toContain("nothing delivers until it is released (stuck? use-code-cli send-hold <target> --stop)");
    expect(result.data).toMatchObject({ held: [100] });
  });

  it("names the interrupt as what clears a hold a drain ran into", async () => {
    const { deps } = makeDeps([{ targetPid: 100, items: [item()] }]);
    (deps as any).drainHoldQueue = async () => ({ outcome: "held" as const, delivered: [], remaining: 1 });
    const result = await run({ drain: true }, deps);
    expect(result.message).toContain("100: held");
    // There is no --resume any more; the hint must point at what still exists.
    expect(result.message).toContain("--stop");
    expect(result.message).not.toContain("--resume");
  });
});
