import { describe, expect, it } from "bun:test";
import { createCdpGate } from "../cdp-gate";

/** A task that resolves when released, recording when it started. */
function held(log: string[], name: string) {
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  return { task: async () => { log.push(`start ${name}`); await done; return name; }, release };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("S7: cdp gate", () => {
  it("runs at most `limit` tasks at once and starts the rest in arrival order", async () => {
    const gate = createCdpGate(2);
    const log: string[] = [];
    const [a, b, c, d] = ["a", "b", "c", "d"].map((n) => held(log, n));
    const runs = [a, b, c, d].map((h) => gate.run(undefined, h!.task, () => "aborted"));
    await tick();
    expect(log).toEqual(["start a", "start b"]);
    expect([gate.active, gate.waiting]).toEqual([2, 2]);
    b!.release();
    await tick();
    expect(log).toEqual(["start a", "start b", "start c"]);
    a!.release();
    c!.release();
    d!.release();
    expect(await Promise.all(runs)).toEqual(["a", "b", "c", "d"]);
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  it("a waiting task whose signal aborts is dropped WITHOUT starting, and its place is not lost", async () => {
    const gate = createCdpGate(1);
    const log: string[] = [];
    const a = held(log, "a");
    const stale = held(log, "stale");
    const fresh = held(log, "fresh");
    const ac = new AbortController();
    const ra = gate.run(undefined, a.task, () => "aborted");
    const rs = gate.run(ac.signal, stale.task, () => "aborted");
    const rf = gate.run(undefined, fresh.task, () => "aborted");
    await tick();
    ac.abort();
    expect(await rs).toBe("aborted");
    expect(gate.waiting).toBe(1);
    a.release();
    await tick();
    fresh.release();
    expect([await ra, await rf]).toEqual(["a", "fresh"]);
    expect(log).toEqual(["start a", "start fresh"]);
  });

  it("an already aborted signal never runs; a task that throws frees its slot", async () => {
    const gate = createCdpGate(1);
    const ac = new AbortController();
    ac.abort();
    let ran = false;
    expect(await gate.run(ac.signal, async () => { ran = true; return "x"; }, () => "aborted")).toBe("aborted");
    expect(ran).toBe(false);
    await expect(gate.run(undefined, async () => { throw new Error("boom"); }, () => "aborted")).rejects.toThrow("boom");
    expect(await gate.run(undefined, async () => "next", () => "aborted")).toBe("next");
    expect(gate.active).toBe(0);
  });

  it("a slot handed to a task that aborted in that same moment passes on to the next one", async () => {
    const gate = createCdpGate(1);
    const log: string[] = [];
    const a = held(log, "a");
    // Turns aborted exactly when the gate wakes the waiter (wake removes its abort
    // listener): the abort lands after the hand-over, before the task could start.
    let aborted = false;
    const racing = {
      get aborted() { return aborted; },
      addEventListener() {},
      removeEventListener() { aborted = true; },
    } as unknown as AbortSignal;
    const ra = gate.run(undefined, a.task, () => "aborted");
    const rs = gate.run(racing, async () => { log.push("start stale"); return "stale"; }, () => "aborted");
    const rn = gate.run(undefined, async () => { log.push("start next"); return "next"; }, () => "aborted");
    await tick();
    a.release();
    expect([await ra, await rs, await rn]).toEqual(["a", "aborted", "next"]);
    expect(log).toEqual(["start a", "start next"]);
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  it("a call arriving as a slot is handed over waits its turn: never more than `limit` at once", async () => {
    const gate = createCdpGate(1);
    let running = 0;
    let most = 0;
    const task = async () => {
      most = Math.max(most, ++running);
      await tick();
      running--;
    };
    const none = () => {};
    // The newcomer arrives in the microtasks right after the first call ends.
    const newcomers: Promise<void>[] = [];
    const arrive = async () => {
      for (let i = 0; i < 5; i++) {
        newcomers.push(gate.run(undefined, task, none));
        await Promise.resolve();
      }
    };
    const first = gate.run(undefined, async () => { await task(); void Promise.resolve().then(arrive); }, none);
    const waiter = gate.run(undefined, task, none);
    await Promise.all([first, waiter]);
    await Promise.all(newcomers);
    expect(newcomers).toHaveLength(5);
    expect(most).toBe(1);
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });
});
