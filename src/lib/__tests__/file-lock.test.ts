import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withLock } from "../file-lock";

describe("withLock", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function tmpLock() {
    const d = mkdtempSync(join(tmpdir(), "lock-"));
    dirs.push(d);
    return join(d, "sub", "state.lock");
  }

  it("returns the result of fn", async () => {
    const lock = tmpLock();
    const res = await withLock(lock, () => 42);
    expect(res).toBe(42);
  });

  it("supports async fn", async () => {
    const lock = tmpLock();
    const res = await withLock(lock, async () => "ok");
    expect(res).toBe("ok");
  });

  it("creates the parent directory", async () => {
    const lock = tmpLock();
    await withLock(lock, () => null);
    expect(existsSync(dirname(lock))).toBe(true);
  });

  it("serializes concurrent access", async () => {
    const lock = tmpLock();
    const order: number[] = [];
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });

    const a = withLock(lock, async () => {
      order.push(1);
      entered();
      await new Promise((r) => setTimeout(r, 50));
      order.push(2);
    });

    // a holds the lock before b starts; otherwise b can win the atomic create.
    await enteredPromise;
    const b = withLock(lock, async () => {
      order.push(3);
    });
    await Promise.all([a, b]);
    expect(order.indexOf(3)).toBeGreaterThan(order.indexOf(2));
  });

  it("times out a caller queued behind a holder in this process, and the queue still serializes", async () => {
    const lock = tmpLock();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const holder = withLock(lock, async () => {
      await held;
      order.push("holder");
    });
    await expect(withLock(lock, () => order.push("timed-out"), { timeoutMs: 10 })).rejects.toThrow("Timed out waiting for the state lock");
    const next = withLock(lock, () => order.push("next"));
    release();
    await Promise.all([holder, next]);
    expect(order).toEqual(["holder", "next"]);
  });

  it("releases the lock so a later call succeeds", async () => {
    const lock = tmpLock();
    await withLock(lock, () => 1);
    const res = await withLock(lock, () => 2);
    expect(res).toBe(2);
  });
});