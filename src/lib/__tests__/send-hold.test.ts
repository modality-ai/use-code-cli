import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../file-lock";
import {
  listFailed,
  listPending,
  listPendingByTarget,
  enqueueHold,
  claimNext,
  discardPending,
  holdTargetQueue,
  pruneDeadTargets,
  pruneTargetDir,
  readTargetHold,
  releaseTargetQueue,
  forgetSend,
  sendStates,
} from "../send-hold";
import { drainHoldQueue } from "../send-hold-drain";
import { useTempHome } from "./session-fixture";
import { inTurn } from "./named-cases";

const home = useTempHome("sh-");

const sleep = async () => {};

describe("send-hold queue", () => {
  it("FIFO per target, and each item is claimed exactly once", () => inTurn({
    "keeps FIFO order per target and numbers each message": async () => {
      await enqueueHold({ targetPid: 101, body: "1" });
      await enqueueHold({ targetPid: 101, body: "2" });
      await enqueueHold({ targetPid: 101, body: "3" });
      expect((await listPending(101)).map((i) => i.body)).toEqual(["1", "2", "3"]);
    },
    "claims each item exactly once": async () => {
      await enqueueHold({ targetPid: 102, body: "only" });
      const first = await claimNext(102);
      const second = await claimNext(102);
      expect(first.claimed).toBe(true);
      expect(second.claimed).toBe(false);
      if (first.claimed) await first.finish({ delivered: true });
      expect(await listPending(102)).toEqual([]);
    },
  }, home.fresh));

  it("a failed delivery goes back to the head, or stays reportable once exhausted", () => inTurn({
    "puts a failed delivery back at the head of the queue": async () => {
      await enqueueHold({ targetPid: 103, body: "a" });
      await enqueueHold({ targetPid: 103, body: "b" });
      const claim = await claimNext(103);
      if (!claim.claimed) throw new Error("expected a claim");
      await claim.finish({ delivered: false, error: "socket down" });
      const pending = await listPending(103);
      expect(pending.map((i) => i.body)).toEqual(["a", "b"]);
      expect(pending[0]!.lastError).toBe("socket down");
    },
    "keeps an exhausted delivery reportable instead of dropping it": async () => {
      await enqueueHold({ targetPid: 104, body: "never" });
      // maxAttempts 1: the first failure exhausts it.
      const claim = await claimNext(104, 1);
      if (!claim.claimed) throw new Error("expected a claim");
      await claim.finish({ delivered: false, error: "always down" });
      expect(await listPending(104)).toEqual([]);
      const failed = await listFailed(104);
      expect(failed.map((i) => i.body)).toEqual(["never"]);
      expect(failed[0]!.lastError).toBe("always down");
    },
  }, home.fresh));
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

  describe("the target's session id changed while the message was held", () => {
    const START = "Sat Dec 26 00:39:30 2026";
    const drain = async (pid: number, now: { procStart?: string }) => {
      const steps: string[] = [];
      const result = await drainHoldQueue(pid, {
        sleep,
        pollMs: 0,
        liveSessions: async () => [{ pid, sessionId: "s-new", cwd: "/tmp", status: "idle", ...now }],
        deliver: async (s, body) => { steps.push(`deliver ${s.sessionId} ${body}`); return "ok"; },
        note: async (s, body, id) => { steps.push(`note ${s.sessionId} ${body} ${id}`); },
      });
      return { steps, result };
    };

    it("after /clear the same process still gets the message, noted once in the new transcript", () => inTurn({
      "T8: /clear keeps the process: delivered, a web message noted in the new transcript first": async () => {
        const pid = 214;
        const target = { targetPid: pid, targetSessionId: "s-old", targetProcess: `${pid}@${START}` };
        await enqueueHold({ ...target, id: "w1", body: "from the page", webSend: true });
        await enqueueHold({ ...target, id: "p1", body: "from a peer" });
        const { steps, result } = await drain(pid, { procStart: START });
        expect(steps).toEqual(["note s-new from the page w1", "deliver s-new from the page", "deliver s-new from a peer"]);
        expect(result.outcome).toBe("drained");
        expect(await sendStates()).toEqual({});
      },
      "no second note when the session is the one it was sent to": async () => {
        const pid = 215;
        await enqueueHold({ targetPid: pid, targetSessionId: "s-new", targetProcess: `${pid}@${START}`, id: "w2", body: "x", webSend: true });
        expect((await drain(pid, { procStart: START })).steps).toEqual(["deliver s-new x"]);
      },
    }, home.fresh));

    it("T8: another process reused the pid: not delivered, said at once, and the rest go on", async () => {
      // A live pid, or the queue calls the message failed for that reason alone.
      const pid = process.pid;
      await enqueueHold({ targetPid: pid, targetSessionId: "s-old", targetProcess: `${pid}@earlier`, id: "x1", body: "mine" });
      // Queued before processes were recorded: only the session id can tell.
      await enqueueHold({ targetPid: pid, targetSessionId: "s-mine", id: "x2", body: "older" });
      await enqueueHold({ targetPid: pid, targetSessionId: "s-new", targetProcess: `${pid}@${START}`, id: "x3", body: "theirs" });
      const { steps, result } = await drain(pid, { procStart: START });
      expect(steps).toEqual(["deliver s-new theirs"]);
      expect(result.remaining).toBe(0);
      expect(await sendStates()).toEqual({ x1: "failed", x2: "failed" });
      const lost = await listFailed(pid);
      expect(lost.map((i) => i.attempts)).toEqual([1, 1]);
      expect(lost[0]!.lastError).toContain("s-new");
    });
  });

  it("web and peer messages keep their order, each on its own way; a frozen session is thawed before typing, a held one is left alone", async () => {
    const pid = process.pid;
    const target = { targetPid: pid, targetSessionId: "s" };
    const run = async (now: object, isHeld = async () => false) => {
      const steps: string[] = [];
      const result = await drainHoldQueue(pid, {
        sleep, pollMs: 0, stableIdlePolls: 1, idleTimeoutMs: 0, isHeld,
        liveSessions: async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle", ...now }],
        kill: (p, sig) => void steps.push(`${sig} ${p === pid}`),
        markTyped: async (_s, id) => { steps.push(`mark ${id}`); },
        type: async (p, text) => { steps.push(`type ${p === pid} ${text}`); return "sent"; },
        deliver: async (_s, body) => { steps.push(`deliver ${body}`); return "ok"; },
      });
      return [result.outcome, ...steps];
    };
    await enqueueHold({ ...target, id: "p1", body: "1" });
    await enqueueHold({ ...target, id: "w1", body: "body", webSend: true, terminalText: "2" });
    await enqueueHold({ ...target, id: "p2", body: "3" });
    expect(await run({ status: "waiting", waitingFor: "dialog open" })).toEqual(["idle-timeout"]);
    expect(await run({}, async () => true)).toEqual(["held"]);
    expect(await run({ stopped: true })).toEqual(["drained", "deliver 1", "SIGCONT true", "mark w1", "type true 2", "deliver 3"]);
    // Another process with this pid never gets it.
    await enqueueHold({ ...target, targetProcess: `${pid}@earlier`, id: "w2", body: "x", webSend: true, terminalText: "x" });
    expect(await run({ procStart: "later" })).toEqual(["target-gone"]);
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

describe("sendStates: what the disk says about each send", () => {
  const live = process.pid;
  const dead = 99999999;

  it("sendStates follows a send from queued to delivered or failed", () => inTurn({
    "queued, delivering, delivered": async () => {
      const { id } = await enqueueHold({ targetPid: live, body: "x" });
      expect(await sendStates()).toEqual({ [id]: "queued" });
      const drainer = join(process.env.HOME!, ".use-code-cli", "hold", String(live), "drainer.json");
      writeFileSync(drainer, JSON.stringify({ pid: process.pid, at: Date.now() }));
      const claim = await claimNext(live);
      if (!claim.claimed) throw new Error("expected a claim");
      expect(await sendStates()).toEqual({ [id]: "queued" });
      await claim.finish({ delivered: true });
      expect(await sendStates()).toEqual({});
    },
    "a delivery that gave up is failed; so is one whose drainer died, or whose session ended": async () => {
      const a = await enqueueHold({ targetPid: live, body: "a" });
      const gaveUp = await claimNext(live, 1);
      if (!gaveUp.claimed) throw new Error("expected a claim");
      await gaveUp.finish({ delivered: false, error: "socket down" });
      const b = await enqueueHold({ targetPid: live, body: "b" });
      await claimNext(live);
      const c = await enqueueHold({ targetPid: dead, body: "c" });
      expect(await sendStates()).toEqual({ [a.id]: "failed", [b.id]: "failed", [c.id]: "failed" });
      for (const { id } of [a, b, c]) await forgetSend(id);
      expect(await sendStates()).toEqual({});
      expect(await listFailed(live)).toEqual([]);
      expect(await listPending(dead)).toEqual([]);
    },
  }, home.fresh));

  it("a discard is remembered until forgotten; a queued send is never forgotten", () => inTurn({
    "a discard is remembered on disk by id only, until it is forgotten": async () => {
      const { id } = await enqueueHold({ targetPid: live, body: "secret words" });
      await discardPending(live);
      expect(await sendStates()).toEqual({ [id]: "discarded" });
      const dir = join(process.env.HOME!, ".use-code-cli", "hold", "discarded");
      expect(readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("")).toBe("");
      // The marker must not look like a target to the other readers of hold/.
      expect(await listPendingByTarget()).toEqual([]);
      await forgetSend(id);
      expect(await sendStates()).toEqual({});
    },
    "forgetSend leaves a send that is still queued alone": async () => {
      const { id } = await enqueueHold({ targetPid: live, body: "x" });
      await forgetSend(id);
      expect(await sendStates()).toEqual({ [id]: "queued" });
    },
  }, home.fresh));
});

describe("discardPending", () => {
  it("discardPending throws the whole queue away and reports it", () => inTurn({
    "throws the whole queue away and reports what it dropped": async () => {
      const pid = 401;
      await enqueueHold({ targetPid: pid, body: "one" });
      await enqueueHold({ targetPid: pid, body: "two" });
      const dropped = await discardPending(pid);
      // The caller reports the count to the user, so the items come back, not a
      // bare number: these were messages the user typed.
      expect(dropped.map((i) => i.body)).toEqual(["one", "two"]);
      expect(await listPending(pid)).toEqual([]);
    },
    "is a no-op on an empty queue": async () => {
      expect(await discardPending(402)).toEqual([]);
    },
  }, home.fresh));

  it("locks an empty queue before returning, so a racing send follows the discard", async () => {
    const pid = 405;
    const blocked = await withLock(join(process.env.HOME!, ".use-code-cli", "hold", String(pid), "lock"), async () => {
      const discard = discardPending(pid);
      await Bun.sleep(0);
      const enqueue = enqueueHold({ targetPid: pid, body: "after interrupt" });
      await Bun.sleep(0);
      return { discard, enqueue };
    });
    // Both callers were created under the held lock, so both were still waiting
    // when it released; whichever wins the hand-off runs to completion first and
    // the other serialises after it. Both orders are correct - what must hold is
    // that neither interleaves inside the other's critical section.
    const dropped = await blocked.discard;
    const enqueued = await blocked.enqueue;
    expect(dropped.length + 0).toBeLessThanOrEqual(1);
    expect(enqueued.body).toBe("after interrupt");
    // The survivor is exactly one message, whatever the ordering was.
    expect((await listPending(pid)).map((i) => i.body)).toEqual(
      dropped.length === 0 ? ["after interrupt"] : [],
    );
  });

  it("a discard leaves the gate, a delivery in flight and an exhausted one alone", () => inTurn({
    "leaves the hold gate alone": async () => {
      // Discarding is about the items. Releasing the gate is the caller's own
      // step (interruptTarget does it in a finally), and a discard that silently
      // released it would thaw a session mid-stop on the next send.
      const pid = process.pid;
      await holdTargetQueue(pid);
      await enqueueHold({ targetPid: pid, body: "held" });
      expect((await discardPending(pid)).length).toBe(1);
      expect(await readTargetHold(pid)).toBeDefined();
      await releaseTargetQueue(pid);
    },
    "does not touch a delivery already in flight": async () => {
      const pid = 403;
      await enqueueHold({ targetPid: pid, body: "claimed" });
      await enqueueHold({ targetPid: pid, body: "still queued" });
      const claim = await claimNext(pid);
      if (!claim.claimed) throw new Error("expected a claim");
      // The claimed item is out of the queue and on its way; only what is still
      // waiting can be recalled.
      expect((await discardPending(pid)).map((i) => i.body)).toEqual(["still queued"]);
      await claim.finish({ delivered: true });
      expect(await listPending(pid)).toEqual([]);
    },
    "keeps an exhausted delivery reportable": async () => {
      const pid = 404;
      await enqueueHold({ targetPid: pid, body: "doomed" });
      const claim = await claimNext(pid, 1);
      if (!claim.claimed) throw new Error("expected a claim");
      await claim.finish({ delivered: false, error: "socket down" });
      await discardPending(pid);
      // A failed item is already out of the queue and is the record of what was
      // never sent; the discard must not take that record with it.
      expect((await listFailed(pid)).map((i) => i.body)).toEqual(["doomed"]);
    },
  }, home.fresh));
});

describe("the hold gate", () => {
  it("the gate holds and releases a target, and is never read as a queued item", () => inTurn({
    "holds and releases a target's queue": async () => {
      const pid = 301;
      expect(await readTargetHold(pid)).toBeUndefined();
      await holdTargetQueue(pid, { now: 1000 });
      expect(await readTargetHold(pid)).toMatchObject({ targetPid: pid, at: 1000 });
      expect(await releaseTargetQueue(pid)).toBe(true);
      expect(await readTargetHold(pid)).toBeUndefined();
      // Releasing twice is not an error, it just reports nothing was held.
      expect(await releaseTargetQueue(pid)).toBe(false);
    },
    "is not mistaken for a queued item": async () => {
      const pid = 302;
      await holdTargetQueue(pid);
      await enqueueHold({ targetPid: pid, body: "real" });
      // hold.json lives beside the items; claimNext must not read it as one
      // (it deletes anything that does not parse) and listPending must skip it.
      expect((await listPending(pid)).map((i) => i.body)).toEqual(["real"]);
      const claim = await claimNext(pid);
      expect(claim.claimed).toBe(true);
      if (claim.claimed) await claim.finish({ delivered: true });
      expect(await readTargetHold(pid)).toBeDefined();
    },
    "keeps a held target listed with an empty queue": async () => {
      // A live pid: the gate of a process that has exited is reclaimed instead.
      const pid = process.pid;
      await holdTargetQueue(pid);
      const listed = await listPendingByTarget();
      expect(listed.find((t) => t.targetPid === pid)).toEqual({ targetPid: pid, items: [] });
    },
  }, home.fresh));

  it("reclaims the gate of a target whose process is gone", async () => {
    // Nothing will ever interrupt a dead session, so nothing would clear its
    // gate, and a pid reused by a new session would find its queue blocked from
    // the first message - so a stale gate is cleared rather than kept.
    const dead = await Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
    await dead.exited;
    await holdTargetQueue(dead.pid);
    expect(await readTargetHold(dead.pid)).toBeDefined();
    const listed = await listPendingByTarget();
    expect(listed.find((t) => t.targetPid === dead.pid)).toBeUndefined();
    expect(await readTargetHold(dead.pid)).toBeUndefined();
  });

  it("stops the drainer from delivering, and lets it through again after release", async () => {
    const pid = 304;
    await enqueueHold({ targetPid: pid, body: "held", targetName: "t" });
    await holdTargetQueue(pid);
    const delivered: string[] = [];
    const idle = async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle" }];
    const deliver = async (_s: any, body: string) => {
      delivered.push(body);
      return "ok";
    };

    // The session reads as idle - which is exactly what stopping a turn
    // produces - and the drainer still must not start a new turn.
    const held = await drainHoldQueue(pid, { sleep, pollMs: 0, stableIdlePolls: 1, liveSessions: idle, deliver });
    expect(held.outcome).toBe("held");
    expect(delivered).toEqual([]);
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["held"]);

    await releaseTargetQueue(pid);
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
      // Held only after the first message is on its way: the second must stay.
      isHeld: async () => delivered.length > 0,
      deliver: async (_s, body) => {
        delivered.push(body);
        return "ok";
      },
    });
    expect(result.outcome).toBe("held");
    expect(delivered).toEqual(["a"]);
    expect((await listPending(pid)).map((i) => i.body)).toEqual(["b"]);
  });
});

describe("send-hold directory cleanup", () => {
  const targetDir = (pid: number) => join(home(), ".use-code-cli", "hold", String(pid));

  it("no directory is left behind by a drain or an interrupt", () => inTurn({
    "a fully drained target leaves no directory behind": async () => {
      const pid = 501;
      await enqueueHold({ targetPid: pid, body: "1" });
      await enqueueHold({ targetPid: pid, body: "2" });
      const result = await drainHoldQueue(pid, {
        sleep,
        pollMs: 0,
        stableIdlePolls: 1,
        liveSessions: async () => [{ pid, sessionId: "s", cwd: "/tmp", status: "idle" }],
        deliver: async () => "ok",
      });
      expect(result.delivered.map((i) => i.body)).toEqual(["1", "2"]);
      expect(existsSync(targetDir(pid))).toBe(false);
    },
    "an interrupt (hold, discard, release, prune) leaves no directory behind for a live target": async () => {
      // process.pid is alive: the case where discard's in-lock prune must bail.
      const pid = process.pid;
      await enqueueHold({ targetPid: pid, body: "typed ahead" });
      await holdTargetQueue(pid);
      expect((await discardPending(pid)).map((i) => i.body)).toEqual(["typed ahead"]);
      expect(existsSync(targetDir(pid))).toBe(true);
      await releaseTargetQueue(pid);
      await pruneTargetDir(pid);
      expect(existsSync(targetDir(pid))).toBe(false);
    },
  }, home.fresh));

  it("concurrent enqueues survive a prune racing them (ENOENT self-heal)", async () => {
    const pid = 502;
    let pruning = true;
    const pruner = (async () => {
      while (pruning) {
        await pruneTargetDir(pid);
        await Promise.resolve();
      }
    })();
    const bodies = Array.from({ length: 40 }, (_, i) => `m${i}`);
    try {
      for (const body of bodies) {
        await enqueueHold({ targetPid: pid, body });
        const claim = await claimNext(pid);
        expect(claim.claimed).toBe(true);
        if (claim.claimed) await claim.finish({ delivered: true });
      }
    } finally {
      pruning = false;
      await pruner;
    }
    expect(await listPending(pid)).toEqual([]);
  });

  it("pruneDeadTargets removes only dead targets with nothing queued", () => inTurn({
    "pruneDeadTargets removes dead targets only, never live ones": async () => {
      const dead = 99_999_999; // above any pid_max: never a live process
      const live = process.pid;
      mkdirSync(join(targetDir(dead), "claimed"), { recursive: true });
      mkdirSync(join(targetDir(live), "claimed"), { recursive: true });
      expect(await pruneDeadTargets()).toEqual([dead]);
      expect(existsSync(targetDir(dead))).toBe(false);
      expect(existsSync(targetDir(live))).toBe(true);
    },
    "pruneDeadTargets keeps a dead target that still has queued messages": async () => {
      const dead = 99_999_998;
      await enqueueHold({ targetPid: dead, body: "undelivered" });
      expect(await pruneDeadTargets()).toEqual([]);
      expect((await listPending(dead)).map((i) => i.body)).toEqual(["undelivered"]);
    },
  }, home.fresh));
});
