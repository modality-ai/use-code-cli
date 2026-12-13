import { describe, expect, it } from "bun:test";
import {
  listFailed,
  listPending,
  listPendingByTarget,
  enqueueHold,
  claimNext,
  pauseTargetQueue,
  readTargetPause,
  resumeTargetQueue,
} from "../send-hold";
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

describe("the pause gate", () => {
  it("holds and releases a target's queue", async () => {
    const pid = 301;
    expect(await readTargetPause(pid)).toBeUndefined();
    await pauseTargetQueue(pid, { frozen: true, now: 1000 });
    expect(await readTargetPause(pid)).toMatchObject({ targetPid: pid, at: 1000, frozen: true });
    expect(await resumeTargetQueue(pid)).toBe(true);
    expect(await readTargetPause(pid)).toBeUndefined();
    // Releasing twice is not an error, it just reports nothing was held.
    expect(await resumeTargetQueue(pid)).toBe(false);
  });

  it("is not mistaken for a queued item", async () => {
    const pid = 302;
    await pauseTargetQueue(pid);
    await enqueueHold({ targetPid: pid, body: "real" });
    // paused.json lives beside the items; claimNext must not read it as one
    // (it deletes anything that does not parse) and listPending must skip it.
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["real"]);
    const claim = await claimNext(pid);
    expect(claim.claimed).toBe(true);
    if (claim.claimed) await claim.finish({ delivered: true });
    expect(await readTargetPause(pid)).toBeDefined();
  });

  it("keeps a paused target listed with an empty queue", async () => {
    // A live pid: the gate of a process that has exited is reclaimed instead.
    const pid = process.pid;
    await pauseTargetQueue(pid);
    const listed = await listPendingByTarget();
    expect(listed.find((t) => t.targetPid === pid)).toEqual({ targetPid: pid, items: [] });
  });

  it("reclaims the gate of a target whose process is gone", async () => {
    // Nothing can resume a dead session (Resume needs a live process to
    // SIGCONT), and a pid reused by a new session would find its queue blocked
    // from the first message, so a stale gate is cleared rather than kept.
    const dead = await Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
    await dead.exited;
    await pauseTargetQueue(dead.pid);
    expect(await readTargetPause(dead.pid)).toBeDefined();
    const listed = await listPendingByTarget();
    expect(listed.find((t) => t.targetPid === dead.pid)).toBeUndefined();
    expect(await readTargetPause(dead.pid)).toBeUndefined();
  });

  it("stops the drainer from delivering, and lets it through again after resume", async () => {
    const pid = 304;
    await enqueueHold({ targetPid: pid, body: "held", targetName: "t" });
    await pauseTargetQueue(pid);
    const delivered: string[] = [];
    const idle = async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle" }];
    const deliver = async (_s: any, body: string) => {
      delivered.push(body);
      return "ok";
    };

    // The session reads as idle - which is exactly what stopping a turn
    // produces - and the drainer still must not start a new turn.
    const held = await drainHoldQueue(pid, { sleep, pollMs: 0, stableIdlePolls: 1, liveSessions: idle, deliver });
    expect(held.outcome).toBe("paused");
    expect(delivered).toEqual([]);
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["held"]);

    await resumeTargetQueue(pid);
    const flowing = await drainHoldQueue(pid, { sleep, pollMs: 0, stableIdlePolls: 1, liveSessions: idle, deliver });
    expect(flowing.outcome).toBe("drained");
    expect(delivered).toEqual(["held"]);
  });

  it("ends an in-flight drain when the gate goes up mid-wait", async () => {
    const pid = 305;
    await enqueueHold({ targetPid: pid, body: "a" });
    await enqueueHold({ targetPid: pid, body: "b" });
    const delivered: string[] = [];
    const result = await drainHoldQueue(pid, {
      sleep,
      pollMs: 0,
      stableIdlePolls: 1,
      liveSessions: async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle" }],
      // Paused only after the first message is on its way: the second must stay.
      isPaused: async () => delivered.length > 0,
      deliver: async (_s, body) => {
        delivered.push(body);
        return "ok";
      },
    });
    expect(result.outcome).toBe("paused");
    expect(delivered).toEqual(["a"]);
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["b"]);
  });
});
