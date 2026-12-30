import { describe, expect, it } from "bun:test";
import { stopTurn } from "../peer";
import { interruptTarget } from "../session-interrupt";
import type { SessionInfo } from "../sessions";
import { inTurn } from "./named-cases";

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

function queueSpy(queued: string[] = [], leftover = 0) {
  const drainersStarted: number[] = [];
  const held: { pid: number }[] = [];
  const released: number[] = [];
  const discarded: number[] = [];
  const pruned: number[] = [];
  /** INFO: The hold, discard, release and prune calls in the order they happened. */
  const order: string[] = [];
  return {
    held,
    released,
    discarded,
    pruned,
    order,
    drainersStarted,
    deps: {
      stopForeground: async () => [],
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
  it("a stop that could not be confirmed is reported as unconfirmed", () => inTurn({
    "does not claim an Escape stop it could not confirm": async () => {
      const spy = queueSpy([]);
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: false }),
      });
      expect(result.data).toMatchObject({ via: "terminal", confirmed: false });
      expect(result.message).toContain("could not be read to confirm");
      expect(result.message).not.toContain("Stopped the running turn");
    },
    "reports an unconfirmed \"now\" abort as unconfirmed": async () => {
      const spy = queueSpy();
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: true, via: "now", msgId: "m1", confirmed: false }),
      });
      expect(result.data).toMatchObject({ via: "now", confirmed: false });
      expect(result.message).toContain("did not go idle within a few seconds");
    },
  }));

  it("stops the turn, discards the queue and leaves nothing held", async () => {
    const spy = queueSpy(["typed ahead"]);
    const result = await interruptTarget(session(), {
      ...spy.deps,
      stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ stopped: true, via: "terminal", frozen: false, discarded: 1, discardedIds: ["m0"] });
    expect(result.data).not.toHaveProperty("queueHeld");
    expect(result.message).toContain("Discarded 1 queued message.");
    expect(result.message).toContain("the next message sent starts a new turn");
    expect(spy.discarded).toEqual([4242]);
    expect(spy.released).toEqual([4242]);
    expect(spy.drainersStarted).toEqual([]);
  });

  it("ends the foreground command inside the hold, and says so", () => inTurn({
    "a terminal session ends its command only when Escape failed": async () => {
      for (const escapeWorks of [false, true]) {
        const spy = queueSpy();
        const result = await interruptTarget(session(), {
          ...spy.deps,
          stopForeground: async () => {
            spy.order.push("shell");
            return [{ id: "toolu_1", command: "sleep 600" }];
          },
          stopTurn: (live, deps) => stopTurn(live, {
            ...deps,
            refresh: async (s) => s,
            listJobs: async () => [{ jobId: "j1", pid: 4242, live: true, controlPath: "/tmp/j1.sock" }] as any,
            getControlTarget: async () => ({ pid: 4242, controlPath: "/tmp/j1.sock", reachable: true }),
            sendJobInput: async () => true,
            readScreen: async () => null,
            sleep: async () => {},
            confirmStop: async () => escapeWorks || spy.order.includes("now"),
            deliverNow: async () => {
              spy.order.push("now");
              return "m1";
            },
          }),
        });
        const stop = escapeWorks ? [] : ["shell", "now"];
        expect(spy.order).toEqual(["hold", ...stop, "discard", "release", "prune"]);
        expect(result.data).toMatchObject({ stopped: true, via: escapeWorks ? "terminal" : "now", confirmed: true });
        expect(result.data?.commands).toEqual(escapeWorks ? undefined : [{ id: "toolu_1", command: "sleep 600" }]);
        expect(result.message.startsWith("Stopped the running command: sleep 600. ")).toBe(!escapeWorks);
      }
    },
    "stops the command after the hold, when the turn stop asks for it": async () => {
      const spy = queueSpy();
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopForeground: async () => {
          spy.order.push("shell");
          return [{ id: "toolu_1", command: "sleep 600" }];
        },
        stopTurn: async (_s, deps) => {
          spy.order.push("stopTurn");
          await deps?.stopForeground?.();
          return { stopped: true, via: "now", msgId: "m1", confirmed: true };
        },
      });
      expect(spy.order).toEqual(["hold", "stopTurn", "shell", "discard", "release", "prune"]);
      expect(result.message).toContain("Stopped the running command: sleep 600.");
      expect(result.message).toContain("Any other tool call that is running finishes first.");
      expect(result.data).toMatchObject({ stopped: true, via: "now", commands: [{ id: "toolu_1", command: "sleep 600" }] });
    },
    "reports the command even when no turn was left to stop": async () => {
      const spy = queueSpy();
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopForeground: async () => [{ id: "toolu_1", command: "sleep 600" }],
        stopTurn: async (_s, deps) => {
          await deps?.stopForeground?.();
          return { stopped: false, via: "none", idle: true, reason: "no turn is running on this session" };
        },
      });
      expect(result.message).toContain("Stopped the running command: sleep 600. No turn is running");
      expect(result.data).toMatchObject({ stopped: false, idle: true, commands: [{ id: "toolu_1", command: "sleep 600" }] });
    },
    "reports the command even when the turn could not be stopped": async () => {
      const spy = queueSpy(["a"]);
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopForeground: async () => [{ id: "toolu_1", command: "sleep 600" }],
        stopTurn: async (_s, deps) => {
          await deps?.stopForeground?.();
          return { stopped: false, via: "none", reason: "SIGSTOP failed" };
        },
      });
      expect(result.success).toBe(false);
      expect(result.message).toStartWith("Stopped the running command: sleep 600. Could not stop the turn of session alpha");
      expect(result.data).toMatchObject({ stopped: false, commands: [{ id: "toolu_1", command: "sleep 600" }] });
      expect(spy.discarded).toEqual([]);
    },
    "a \"now\" abort without a stopped command still warns about a running tool call": async () => {
      const result = await interruptTarget(session(), {
        ...queueSpy().deps,
        stopTurn: async () => ({ stopped: true, via: "now", msgId: "m1", confirmed: true }),
      });
      expect(result.message).toContain("was not generated. A tool call that is running finishes first. The session confirmed");
    },
    "without a running command the answer is unchanged": async () => {
      const spy = queueSpy();
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
      });
      expect(result.data).not.toHaveProperty("commands");
      expect(result.message).not.toContain("running command");
    },
    "a throw from the command stop still brings the gate down": async () => {
      const spy = queueSpy();
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopForeground: async () => {
          throw new Error("boom");
        },
        stopTurn: async (_s, deps) => {
          await deps?.stopForeground?.();
          return { stopped: true, via: "now", msgId: "m1", confirmed: true };
        },
      }).catch((e) => e);
      expect(spy.released).toEqual([4242]);
      expect(result).toBeInstanceOf(Error);
    },
  }));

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
    // REASON: A drainer could deliver a message if the hold ended before the discard. The prune is
    // last because the directory cannot be removed while the hold is up.
    expect(spy.order).toEqual(["hold", "discard", "release", "prune"]);
    expect(spy.pruned).toEqual([4242]);
  });

  it("a frozen session is woken before the stop and released after it", () => inTurn({
    "releases a frozen session too, because nothing else ever would": async () => {
      const spy = queueSpy(["a"]);
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: true, via: "sigstop", reason: "no terminal" }),
      });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ frozen: true, via: "sigstop", discarded: 1 });
      // REASON: Delivering the next message wakes a frozen process, so a hold kept here would block
      // every message forever.
      expect(spy.released).toEqual([4242]);
      expect(result.message).toContain("thaws it on delivery");
      expect(result.message).not.toContain("Resume");
    },
    "wakes a frozen process before trying to stop its turn": async () => {
      const signals: [number, string][] = [];
      const spy = queueSpy();
      await interruptTarget({ ...session(), stopped: true } as SessionInfo, {
        ...spy.deps,
        kill: (pid, signal) => { signals.push([pid, signal]); },
        stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
      });
      // REASON: A process in SIGSTOP cannot act on Escape.
      expect(signals).toEqual([[4242, "SIGCONT"]]);
    },
  }));

  it("the queue goes when there was no turn, and stays when the turn could not be stopped", () => inTurn({
    "still clears the queue when there was no turn to stop": async () => {
      const spy = queueSpy(["stale"]);
      const result = await interruptTarget(session({ status: "idle" }), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: false, via: "none", idle: true, reason: "no turn is running" }),
      });
      expect(result.success).toBe(true);
      // REASON: A message held from earlier would become the next turn.
      expect(result.data).toMatchObject({ stopped: false, idle: true, frozen: false, discarded: 1 });
      expect(spy.released).toEqual([4242]);
    },
    "keeps the queue when the turn could not be stopped at all": async () => {
      const spy = queueSpy(["a"]);
      const result = await interruptTarget(session(), {
        ...spy.deps,
        stopTurn: async () => ({ stopped: false, via: "none", reason: "no terminal, no interrupt, and SIGSTOP failed" }),
      });
      expect(result.success).toBe(false);
      // REASON: Discarding would lose the user's messages without stopping the turn.
      expect(spy.discarded).toEqual([]);
      // REASON: Nothing else would release the hold.
      expect(spy.released).toEqual([4242]);
      expect(result.message).toContain("Could not stop the turn");
    },
  }));

  it("refuses an offline session before touching its queue", async () => {
    const spy = queueSpy(["a"]);
    const result = await interruptTarget(session({ online: false }), spy.deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("offline");
    expect(spy.held).toEqual([]);
    expect(spy.discarded).toEqual([]);
  });

  it("the gate comes down again when the stop or the discard throws", () => inTurn({
    "takes the gate back down when the stop ladder throws": async () => {
      const spy = queueSpy(["a"]);
      const boom = new Error("ladder exploded");
      await expect(
        interruptTarget(session(), { ...spy.deps, stopTurn: async () => { throw boom; } }),
      ).rejects.toThrow("ladder exploded");
      // REASON: Nothing else would release a hold left up after a throw.
      expect(spy.released).toEqual([4242]);
      expect(spy.discarded).toEqual([]);
    },
    "takes the gate back down when the discard throws": async () => {
      const spy = queueSpy(["a"]);
      await expect(
        interruptTarget(session(), {
          ...spy.deps,
          stopTurn: async () => ({ stopped: true, via: "terminal", jobId: "j1", confirmed: true }),
          discardQueue: async () => { throw new Error("queue unreadable"); },
        }),
      ).rejects.toThrow("queue unreadable");
      // REASON: The only recovery for a stuck hold is another interrupt, which would fail at the same
      // discard.
      expect(spy.released).toEqual([4242]);
    },
  }));
});
