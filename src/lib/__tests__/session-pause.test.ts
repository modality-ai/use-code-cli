import { describe, expect, it } from "bun:test";
import { pauseTarget, resumeTarget } from "../session-pause";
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

/** Records every pause/resume the call makes against the queue. */
function queueSpy(existing?: { frozen: boolean }, pending = 0) {
  const held: { pid: number; frozen?: boolean }[] = [];
  const released: number[] = [];
  const drainers: number[] = [];
  return {
    held,
    released,
    drainers,
    deps: {
      // Stubbed so no test ever spawns a real drainer process.
      pendingCount: async () => pending,
      readPause: async (pid: number) =>
        existing ? { targetPid: pid, at: 0, frozen: existing.frozen } : undefined,
      pauseQueue: async (pid: number, input: { frozen?: boolean } = {}) => {
        held.push({ pid, frozen: input.frozen });
        return { targetPid: pid, at: 0, frozen: input.frozen === true };
      },
      resumeQueue: async (pid: number) => {
        released.push(pid);
        return true;
      },
      startDrainer: (pid: number) => {
        drainers.push(pid);
        return 999;
      },
    },
  };
}

describe("pauseTarget", () => {
  it("stops the turn and holds the queue in one action", async () => {
    const spy = queueSpy();
    const result = await pauseTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1" }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ stopped: true, via: "terminal", frozen: false, queueHeld: true });
    // The whole point: without this the next queued message restarts the session.
    expect(spy.held).toEqual([{ pid: 4242, frozen: false }]);
  });

  it("records the SIGSTOP last resort as a frozen pause", async () => {
    const spy = queueSpy();
    const result = await pauseTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "sigstop", reason: "no terminal" }),
    });
    expect(result.data).toMatchObject({ frozen: true, queueHeld: true });
    // The gate goes up before the ladder runs, so `frozen` is only known on the
    // second write. A frozen process is SIGCONT'd by delivery, so what matters
    // is that the marker ends up frozen and the gate was never down in between.
    expect(spy.held).toEqual([
      { pid: 4242, frozen: false },
      { pid: 4242, frozen: true },
    ]);
    expect(spy.released).toEqual([]);
  });

  it("holds the queue before the stop ladder runs, not after it", async () => {
    const spy = queueSpy();
    let heldWhenStopped = -1;
    await pauseTarget(session(), {
      ...spy.deps,
      // The "now" rung waits seconds for the session to confirm it went idle. A
      // drainer parked on exactly that idle reading would deliver during the
      // wait, so the gate has to already be up when the ladder starts.
      stopTurn: async () => {
        heldWhenStopped = spy.held.length;
        return { stopped: true, via: "now", msgId: "m1", confirmed: true };
      },
    });
    expect(heldWhenStopped).toBe(1);
  });

  it("holds the queue of an idle target, where there is no turn to stop", async () => {
    const spy = queueSpy();
    const result = await pauseTarget(session({ status: "idle" }), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: false, via: "none", idle: true, reason: "no turn is running" }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ stopped: false, idle: true, queueHeld: true });
    expect(spy.held).toEqual([{ pid: 4242, frozen: false }]);
  });

  it("does not claim a pause it could not make", async () => {
    const spy = queueSpy();
    const result = await pauseTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: false, via: "none", reason: "SIGSTOP failed: kill ESRCH" }),
    });
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({ queueHeld: false });
    // The turn is still running: a held queue would claim a pause that does not
    // exist, and the UI would show Resume for a session nothing stopped. The
    // gate went up first (see above), so the failure has to take it back down.
    expect(spy.held).toEqual([{ pid: 4242, frozen: false }]);
    expect(spy.released).toEqual([4242]);
  });

  it("passes the \"now\" abort's confirmation through unchanged", async () => {
    const spy = queueSpy();
    const unconfirmed = await pauseTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "now", msgId: "m1", confirmed: false }),
    });
    expect(unconfirmed.data).toMatchObject({ via: "now", confirmed: false });
    expect(unconfirmed.message).toContain("did not go idle");
  });

  it("takes the gate back down when the stop ladder throws", async () => {
    const spy = queueSpy();
    await expect(
      pauseTarget(session(), {
        ...spy.deps,
        stopTurn: async () => {
          throw new Error("liveSessions failed");
        },
      }),
    ).rejects.toThrow("liveSessions failed");
    // The gate goes up before the ladder runs, so a ladder that throws must not
    // leave behind a pause that nothing reported and nothing can clear.
    expect(spy.released).toEqual([4242]);
  });

  it("refuses an offline target without touching the queue", async () => {
    const spy = queueSpy();
    const result = await pauseTarget(session({ online: false }), {
      ...spy.deps,
      stopTurn: async () => {
        throw new Error("stopTurn must not run for an offline session");
      },
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("offline");
    expect(spy.held).toEqual([]);
  });

  it("wakes a frozen process before trying to stop its turn", async () => {
    const spy = queueSpy();
    const signals: string[] = [];
    await pauseTarget({ ...session(), stopped: true } as SessionInfo, {
      ...spy.deps,
      kill: (_pid, signal) => signals.push(signal),
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1" }),
    });
    // A frozen process cannot act on Escape, so Pause must thaw it first.
    expect(signals).toEqual(["SIGCONT"]);
  });
});

describe("resumeTarget", () => {
  it("wakes the process, releases the queue and hands it to a drainer", async () => {
    const spy = queueSpy(undefined, 1);
    const result = await resumeTarget(session({ status: "idle" }), {
      ...spy.deps,
      unpauseSession: async () => ({ success: true, message: "Unpaused alpha (pid 4242).", data: { unpause: "sigcont" } }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ queueReleased: true, drainerPid: 999 });
    expect(spy.released).toEqual([4242]);
    expect(spy.drainers).toEqual([4242]);
    expect(result.message).toContain("Held messages");
  });

  it("keeps the gate up when the process could not be woken", async () => {
    const spy = queueSpy();
    const result = await resumeTarget(session(), {
      ...spy.deps,
      unpauseSession: async () => ({ success: false, message: "Could not unpause alpha (pid 4242): kill ESRCH." }),
    });
    expect(result.success).toBe(false);
    // A failed SIGCONT means the session is not back: releasing the queue would
    // let a drainer deliver into a process that cannot read.
    expect(spy.released).toEqual([]);
    expect(spy.drainers).toEqual([]);
  });

  it("does not start a drainer when nothing was held", async () => {
    const spy = queueSpy();
    const result = await resumeTarget(session(), {
      ...spy.deps,
      resumeQueue: async () => false,
      unpauseSession: async () => ({ success: true, message: "Unpaused alpha (pid 4242)." }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ queueReleased: false });
    expect(result.data?.drainerPid).toBeUndefined();
    expect(spy.drainers).toEqual([]);
  });

  it("starts no drainer for a released but empty queue", async () => {
    // A pause with nothing queued is the common case (Pause on a busy session
    // with no backlog); spawning a drainer there only to have it read the empty
    // queue and exit is work for nothing.
    const spy = queueSpy(undefined, 0);
    const result = await resumeTarget(session(), {
      ...spy.deps,
      unpauseSession: async () => ({ success: true, message: "Unpaused alpha (pid 4242)." }),
    });
    expect(result.data).toMatchObject({ queueReleased: true, pending: 0 });
    expect(spy.drainers).toEqual([]);
    expect(result.message).not.toContain("Held messages");
  });
});

describe("resumeTarget and the turn it cannot undo", () => {
  it("reports that a frozen pause resumes its interrupted turn", async () => {
    const spy = queueSpy({ frozen: true });
    const result = await resumeTarget(session({ status: "idle" }), {
      ...spy.deps,
      unpauseSession: async () => ({ success: true, message: "Unpaused alpha (pid 4242)." }),
    });
    expect(result.data).toMatchObject({ wasFrozen: true });
    // SIGSTOP froze the process mid-turn, so SIGCONT puts that turn back on the
    // CPU. Resume is not an undo and must not read like one.
    expect(result.message).toContain("continues from where it was");
  });

  it("does not claim a continuing turn after an in-band stop", async () => {
    const spy = queueSpy({ frozen: false });
    const result = await resumeTarget(session({ status: "idle" }), {
      ...spy.deps,
      unpauseSession: async () => ({ success: true, message: "Unpaused alpha (pid 4242)." }),
    });
    expect(result.data).toMatchObject({ wasFrozen: false });
    expect(result.message).not.toContain("continues from where it was");
  });

  it("reads the pause before releasing it, so the flag is not lost", async () => {
    const spy = queueSpy({ frozen: true });
    const order: string[] = [];
    await resumeTarget(session({ status: "idle" }), {
      ...spy.deps,
      readPause: async (pid: number) => {
        order.push("read");
        return { targetPid: pid, at: 0, frozen: true };
      },
      resumeQueue: async () => {
        order.push("release");
        return true;
      },
      unpauseSession: async () => ({ success: true, message: "ok" }),
    });
    expect(order).toEqual(["read", "release"]);
  });
});
