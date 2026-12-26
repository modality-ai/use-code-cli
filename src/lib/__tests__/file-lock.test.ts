import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureDir, withLock } from "../file-lock";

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
describe("ensureDir: a recursive mkdir racing an rmdir of the same directory", () => {
  const roots: string[] = [];
  afterEach(() => {
    while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  });
  const tmpDir = () => {
    const root = mkdtempSync(join(tmpdir(), "ensure-dir-"));
    roots.push(root);
    return join(root, "hold", "502");
  };
  const eexist = (dir: string) => Object.assign(new Error(`EEXIST: file already exists, mkdir '${dir}'`), { code: "EEXIST" });
  const real = (dir: string) => void mkdirSync(dir, { recursive: true });

  it("creates the directory again when a prune removed it mid-mkdir (the EEXIST race)", () => {
    const dir = tmpDir();
    const calls: string[] = [];
    // The race as Bun shows it: the directory exists at mkdir, then a prune
    // removes it before mkdir checks it is a directory, and EEXIST escapes.
    const racing = (d: string) => {
      calls.push(d);
      if (calls.length === 1) {
        real(d);
        rmdirSync(d);
        throw eexist(d);
      }
      real(d);
    };
    ensureDir(dir, racing);
    expect(existsSync(dir)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("EEXIST on a directory that exists is the goal reached: no retry", () => {
    const dir = tmpDir();
    real(dir);
    let calls = 0;
    ensureDir(dir, (d) => {
      calls += 1;
      throw eexist(d);
    });
    expect(calls).toBe(1);
  });

  it("gives up after a bounded number of attempts, and a file in the way is a real error", () => {
    const dir = tmpDir();
    real(dirname(dir));
    writeFileSync(dir, "not a directory");
    let calls = 0;
    expect(() =>
      ensureDir(dir, (d) => {
        calls += 1;
        throw eexist(d);
      }),
    ).toThrow(/EEXIST/);
    expect(calls).toBe(5);
  });

  it("other errors are never retried", () => {
    let calls = 0;
    expect(() =>
      ensureDir(tmpDir(), () => {
        calls += 1;
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }),
    ).toThrow(/EACCES/);
    expect(calls).toBe(1);
  });
});
