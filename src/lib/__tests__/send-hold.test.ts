import { describe, expect, it } from "bun:test";
import { listFailed, listPending, enqueueHold, claimNext } from "../send-hold";
import { drainHoldQueue } from "../send-hold-drain";
import { useTempHome } from "./session-fixture";

useTempHome("sh-");

const sleep = async () => {};

describe("send-hold queue", () => {
  it("keeps FIFO order per target and numbers each message", async () => {
    await enqueueHold({ targetPid: 101, body: "1" });
    await enqueueHold({ targetPid: 101, body: "2" });
    await enqueueHold({ targetPid: 101, body: "3" });
    expect((await listPending(101)).map((i) => i.body)).toEqual(["1", "2", "3"]);
  });

  it("claims each item exactly once", async () => {
    await enqueueHold({ targetPid: 102, body: "only" });
    const first = await claimNext(102);
    const second = await claimNext(102);
    expect(first.claimed).toBe(true);
    expect(second.claimed).toBe(false);
    if (first.claimed) await first.finish({ delivered: true });
    expect(await listPending(102)).toEqual([]);
  });

  it("puts a failed delivery back at the head of the queue", async () => {
    await enqueueHold({ targetPid: 103, body: "a" });
    await enqueueHold({ targetPid: 103, body: "b" });
    const claim = await claimNext(103);
    if (!claim.claimed) throw new Error("expected a claim");
    await claim.finish({ delivered: false, error: "socket down" });
    const pending = await listPending(103);
    expect(pending.map((i) => i.body)).toEqual(["a", "b"]);
    expect(pending[0]!.lastError).toBe("socket down");
  });

  it("keeps an exhausted delivery reportable instead of dropping it", async () => {
    await enqueueHold({ targetPid: 104, body: "never" });
    // maxAttempts 1: the first failure exhausts it.
    const claim = await claimNext(104, 1);
    if (!claim.claimed) throw new Error("expected a claim");
    await claim.finish({ delivered: false, error: "always down" });
    expect(await listPending(104)).toEqual([]);
    const failed = await listFailed(104);
    expect(failed.map((i) => i.body)).toEqual(["never"]);
    expect(failed[0]!.lastError).toBe("always down");
  });
});

describe("drainHoldQueue", () => {
  it("delivers three held messages as three separate turns, in order, once each", async () => {
    const pid = 201;
    for (const body of ["1", "2", "3"]) await enqueueHold({ targetPid: pid, body, targetName: "t" });
    // Polls: busy, busy, idle (deliver 1), busy (turn 1 runs), idle (deliver 2),
    // busy, idle (deliver 3), busy, idle (turn 3 finished). Past the script the
    // target stays idle.
    const script = ["busy", "busy", "idle", "busy", "idle", "busy", "idle", "busy", "idle"];
    let poll = 0;
    const delivered: string[] = [];
    const result = await drainHoldQueue(pid, {
      sleep,
      pollMs: 0,
      stableIdlePolls: 1,
      liveSessions: async () => [
        { pid, sessionId: "s", cwd: "/tmp", status: script[poll++] ?? "idle" },
      ],
      deliver: async (_s, body) => {
        delivered.push(body);
        return "ok";
      },
    });
    expect(result.outcome).toBe("drained");
    expect(result.remaining).toBe(0);
    expect(delivered).toEqual(["1", "2", "3"]);
  });

  it("leaves the item queued when the target is offline", async () => {
    const pid = 202;
    await enqueueHold({ targetPid: pid, body: "kept" });
    const result = await drainHoldQueue(pid, {
      sleep,
      pollMs: 0,
      idleTimeoutMs: 0,
      liveSessions: async () => [],
      deliver: async () => "ok",
    });
    expect(result.delivered).toEqual([]);
    expect(result.outcome).toBe("target-gone");
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["kept"]);
  });

  it("keeps the message queued when the pid now belongs to another session", async () => {
    const pid = 204;
    await enqueueHold({ targetPid: pid, body: "mine", targetSessionId: "s-mine" });
    const delivered: string[] = [];
    const result = await drainHoldQueue(pid, {
      sleep,
      pollMs: 0,
      liveSessions: async () => [{ pid, sessionId: "s-stranger", cwd: "/tmp", status: "idle" }],
      deliver: async (_s, body) => {
        delivered.push(body);
        return "ok";
      },
    });
    expect(delivered).toEqual([]);
    expect(result.outcome).toBe("target-gone");
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["mine"]);
    expect((await listPending(pid))[0]!.lastError).toContain("s-stranger");
  });

  it("does not double-deliver when two drainers run at once", async () => {
    const pid = 203;
    await enqueueHold({ targetPid: pid, body: "1" });
    await enqueueHold({ targetPid: pid, body: "2" });
    const delivered: string[] = [];
    // Hold the first delivery open so the second drainer really runs while the
    // first one owns the queue.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const config = {
      sleep,
      pollMs: 0,
      liveSessions: async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle" }],
      deliver: async (_s: any, body: string) => { delivered.push(body); await gate; return "ok"; },
    };
    const a = drainHoldQueue(pid, config);
    const b = drainHoldQueue(pid, config);
    await Bun.sleep(5);
    release();
    const results = await Promise.all([a, b]);
    expect(delivered).toEqual(["1", "2"]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["already-draining", "drained"]);
  });
});
