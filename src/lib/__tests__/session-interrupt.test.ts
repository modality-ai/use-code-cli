import { describe, expect, it } from "bun:test";
import { interruptTarget } from "../session-interrupt";
import type { SessionInfo } from "../sessions";

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    pid: 4242,
    sessionId: "s-1",
    name: "alpha",
    cwd: "/tmp/a",
    online: true,
    status: "busy",
    updatedAt: 1,
    ...overrides,
  } as SessionInfo;
}

/** Records every hold/release/discard the call makes against the queue. */
function queueSpy(queued: string[] = [], leftover = 0) {
  const drainersStarted: number[] = [];
  const held: { pid: number }[] = [];
  const released: number[] = [];
  const discarded: number[] = [];
  const pruned: number[] = [];
  /** Gate and discard calls in the order they happened; the ordering matters. */
  const order: string[] = [];
  return {
    held,
    released,
    discarded,
    pruned,
    order,
    drainersStarted,
    deps: {
      listPending: async (pid: number) =>
        Array.from({ length: leftover }, (_, i) => ({ id: `late${i}`, seq: i + 1, targetPid: pid, body: "late", enqueuedAt: 0, attempts: 0, status: "queued" as const })),
      startDrainer: (pid: number) => {
        drainersStarted.push(pid);
        return 1;
      },
      discardQueue: async (pid: number) => {
        discarded.push(pid);
        order.push("discard");
        return queued.map((body, i) => ({ id: `m${i}`, seq: i + 1, targetPid: pid, body, enqueuedAt: 0, attempts: 0, status: "queued" as const }));
      },
      holdQueue: async (pid: number) => {
        held.push({ pid });
        order.push("hold");
        return { targetPid: pid, at: 0 };
      },
      releaseQueue: async (pid: number) => {
        released.push(pid);
        order.push("release");
        return true;
      },
      pruneQueueDir: async (pid: number) => {
        pruned.push(pid);
        order.push("prune");
      },
    },
  };
}

describe("interruptTarget", () => {
  it("does not claim an Escape stop it could not confirm", async () => {
    const spy = queueSpy([]);
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: false }),
    });
    expect(result.data).toMatchObject({ via: "terminal", confirmed: false });
    expect(result.message).toContain("could not be read to confirm");
    expect(result.message).not.toContain("Stopped the running turn");
  });

  it("stops the turn, discards the queue and leaves nothing held", async () => {
    const spy = queueSpy(["typed ahead"]);
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
    });
    expect(result.success).toBe(true);
    // Nothing held and nothing to resume: the next message the user sends is
    // simply the next turn. Nothing is left for the user to undo.
    expect(result.data).toMatchObject({ stopped: true, via: "terminal", frozen: false, discarded: 1, discardedIds: ["m0"] });
    expect(result.data).not.toHaveProperty("queueHeld");
    expect(result.message).toContain("Discarded 1 queued message.");
    expect(result.message).toContain("the next message sent starts a new turn");
    expect(spy.discarded).toEqual([4242]);
    expect(spy.released).toEqual([4242]);
    expect(spy.drainersStarted).toEqual([]);
  });

  it("starts a drainer for a send that landed between the discard and the release", async () => {
    const spy = queueSpy([], 1);
    await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
    });
    expect(spy.drainersStarted).toEqual([4242]);
  });

  it("holds the gate across the stop and drops it only after the discard", async () => {
    const spy = queueSpy(["a", "b"]);
    await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
    });
    // The stop takes seconds and a drainer parked on the idle reading it
    // produces would deliver into that window, so the gate has to outlive it -
    // and the discard has to happen while the gate is still up, or a message
    // slips in between the two. The empty directory is pruned last, outside
    // the lock and with the gate down, or its rmdir could never succeed.
    expect(spy.order).toEqual(["hold", "discard", "release", "prune"]);
    expect(spy.pruned).toEqual([4242]);
  });

  it("releases a frozen session too, because nothing else ever would", async () => {
    const spy = queueSpy(["a"]);
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "sigstop", reason: "no terminal" }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ frozen: true, via: "sigstop", discarded: 1 });
    // With no resume left anywhere, a gate kept over a frozen process would
    // block every message forever. Releasing it means the next message is
    // delivered - and delivery SIGCONTs a stopped process, so sending is what
    // thaws it.
    expect(spy.released).toEqual([4242]);
    expect(result.message).toContain("thaws it on delivery");
    expect(result.message).not.toContain("Resume");
  });

  it("still clears the queue when there was no turn to stop", async () => {
    const spy = queueSpy(["stale"]);
    const result = await interruptTarget(session({ status: "idle" }), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: false, via: "none", idle: true, reason: "no turn is running" }),
    });
    expect(result.success).toBe(true);
    // Nothing was running, but a message held from earlier would still become
    // the next turn, which is exactly what the interrupt is there to prevent.
    // This is also the recovery for a gate left behind by an interrupt that
    // died mid-stop: it ends with a release either way.
    expect(result.data).toMatchObject({ stopped: false, idle: true, frozen: false, discarded: 1 });
    expect(spy.released).toEqual([4242]);
  });

  it("keeps the queue when the turn could not be stopped at all", async () => {
    const spy = queueSpy(["a"]);
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: false, via: "none", reason: "no terminal, no interrupt, and SIGSTOP failed" }),
    });
    expect(result.success).toBe(false);
    // The turn is still running: throwing the queue away here would destroy
    // messages and change nothing about the turn the user wanted stopped.
    expect(spy.discarded).toEqual([]);
    // The gate still comes down, or it would claim a hold nothing can clear.
    expect(spy.released).toEqual([4242]);
    expect(result.message).toContain("Could not stop the turn");
  });

  it("reports an unconfirmed \"now\" abort as unconfirmed", async () => {
    const spy = queueSpy();
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "now", msgId: "m1", confirmed: false }),
    });
    expect(result.data).toMatchObject({ via: "now", confirmed: false });
    expect(result.message).toContain("did not go idle within a few seconds");
  });

  it("refuses an offline session before touching its queue", async () => {
    const spy = queueSpy(["a"]);
    const result = await interruptTarget(session({ online: false }), spy.deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("offline");
    expect(spy.held).toEqual([]);
    expect(spy.discarded).toEqual([]);
  });

  it("takes the gate back down when the stop ladder throws", async () => {
    const spy = queueSpy(["a"]);
    const boom = new Error("ladder exploded");
    await expect(
      interruptTarget(session(), { ...spy.deps, stopTurn: async () => { throw boom; } }),
    ).rejects.toThrow("ladder exploded");
    // A ladder that threw rather than reporting a failure must not leave a gate
    // behind: nothing resumes anything, so it would wedge the queue.
    expect(spy.released).toEqual([4242]);
    expect(spy.discarded).toEqual([]);
  });

  it("takes the gate back down when the discard throws", async () => {
    const spy = queueSpy(["a"]);
    await expect(
      interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
        discardQueue: async () => { throw new Error("queue unreadable"); },
      }),
    ).rejects.toThrow("queue unreadable");
    // Another interrupt is the only recovery for a gate left up, and it reaches
    // this same discard - so a gate kept here could never come down again.
    expect(spy.released).toEqual([4242]);
  });

  it("wakes a frozen process before trying to stop its turn", async () => {
    const signals: [number, string][] = [];
    const spy = queueSpy();
    await interruptTarget({ ...session(), stopped: true } as SessionInfo, {
      ...spy.deps,
      kill: (pid, signal) => { signals.push([pid, signal]); },
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
    });
    // A frozen process cannot act on Escape, so it is thawed first.
    expect(signals).toEqual([[4242, "SIGCONT"]]);
  });
});
