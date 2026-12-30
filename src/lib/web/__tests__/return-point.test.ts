import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  MARK_TTL_MS,
  RETURN_MAX,
  RETURN_TTL_MS,
  markReturn,
  originOf,
  pick,
  prune,
  recordNavigation,
  resetReturnPointForTests,
  takeRestore,
} from "../return-point";
import { inTurn } from "../../__tests__/named-cases";

/** In-memory stand-in for sessionStorage; never the real one. */
class FakeStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.has(k) ? this.data.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, String(v));
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
  clear() {
    this.data.clear();
  }
  key(i: number) {
    return [...this.data.keys()][i] ?? null;
  }
  get length() {
    return this.data.size;
  }
}

const g = globalThis as any;
let saved: PropertyDescriptor | undefined;
let fake: FakeStorage;
const install = (value: unknown) =>
  Object.defineProperty(g, "sessionStorage", { configurable: true, writable: true, value });

const setUp = () => {
  saved = Object.getOwnPropertyDescriptor(g, "sessionStorage");
  fake = new FakeStorage();
  install(fake);
  resetReturnPointForTests();
};
beforeEach(setUp);

const tearDown = () => {
  if (saved) Object.defineProperty(g, "sessionStorage", saved);
  else delete g.sessionStorage;
  resetReturnPointForTests();
};
afterEach(tearDown);

const T0 = Date.UTC(2026, 11, 25, 9, 0, 0);

describe("recordNavigation / originOf", () => {
  it("records where a page was entered from, with a snapshot", () => inTurn({
    "round-trips where a page was entered from": () => {
      recordNavigation("/my/session/po?x=1", "/my/terminal/pty-1-9", T0);
      const rec = originOf("/my/terminal/pty-1-9", T0 + 1000);
      expect(rec).toMatchObject({ from: "/my/session/po?x=1", at: T0 });
      expect(typeof rec!.label).toBe("string");
    },
    "saves a snapshot of the page being left": () => {
      recordNavigation("/my/sessions", "/my/session/a", T0);
      markReturn("/my/sessions", T0 + 5);
      expect(takeRestore("/my/sessions", T0 + 10)).toMatchObject({ scrollY: expect.any(Number), at: T0 });
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("records expire, and the oldest go first", () => inTurn({
    "expires after RETURN_TTL_MS": () => {
      recordNavigation("/my/sessions", "/my/session/a", T0);
      expect(originOf("/my/session/a", T0 + RETURN_TTL_MS)).not.toBeNull();
      expect(originOf("/my/session/a", T0 + RETURN_TTL_MS + 1)).toBeNull();
    },
    "keeps at most RETURN_MAX records: the 21st drops the oldest": () => {
      for (let i = 0; i <= RETURN_MAX; i++) recordNavigation("/my/sessions", `/my/session/s${i}`, T0 + i);
      expect(originOf("/my/session/s0", T0 + 100)).toBeNull();
      expect(originOf("/my/session/s1", T0 + 100)).not.toBeNull();
      expect(originOf(`/my/session/s${RETURN_MAX}`, T0 + 100)).not.toBeNull();
      const stored = JSON.parse(fake.getItem("ucc:return:v1")!);
      expect(Object.keys(stored.records)).toHaveLength(RETURN_MAX);
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("no origin for a direct visit, the page itself or an outside address", () => inTurn({
    "is null for a direct visit and when from equals the page itself": () => {
      expect(originOf("/my/uploads", T0)).toBeNull();
      recordNavigation("/my/uploads", "/my/uploads", T0);
      expect(originOf("/my/uploads", T0)).toBeNull();
      fake.setItem(
        "ucc:return:v1",
        JSON.stringify({ records: { "/my/uploads": { from: "/my/uploads", label: "Uploads", at: T0 } }, snapshots: {} }),
      );
      expect(originOf("/my/uploads", T0)).toBeNull();
    },
    "ignores a stored origin that is not an in-app path (it becomes a link href)": () => {
      for (const from of ["javascript:alert(1)", "//evil.example/x", "https://evil.example/", ""]) {
        fake.setItem(
          "ucc:return:v1",
          JSON.stringify({ records: { "/my/uploads": { from, label: "x", at: T0 } }, snapshots: {} }),
        );
        expect(originOf("/my/uploads", T0)).toBeNull();
      }
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("markReturn / takeRestore", () => {
  const setUp2 = () => recordNavigation("/my/sessions", "/my/session/a", T0);
  beforeEach(setUp2);

  it("a snapshot comes back once, for the marked page, while it is fresh", () => inTurn({
    "returns the snapshot only after markReturn, and only once": () => {
      expect(takeRestore("/my/sessions", T0 + 1)).toBeNull();
      markReturn("/my/sessions", T0 + 2);
      expect(takeRestore("/my/sessions", T0 + 3)).not.toBeNull();
      expect(takeRestore("/my/sessions", T0 + 4)).toBeNull();
    },
    "a mark for another page restores nothing here": () => {
      markReturn("/my/schedule", T0 + 1);
      expect(takeRestore("/my/sessions", T0 + 2)).toBeNull();
    },
    "a forward move elsewhere drops a pending mark; one to the marked page keeps it": () => {
      markReturn("/my/sessions", T0 + 1);
      recordNavigation("/my/session/a", "/my/trash", T0 + 2);
      expect(takeRestore("/my/sessions", T0 + 3)).toBeNull();

      markReturn("/my/sessions", T0 + 4);
      // A crumb marks its target, then navigates to it.
      recordNavigation("/my/session/a", "/my/sessions", T0 + 5);
      expect(takeRestore("/my/sessions", T0 + 6)).not.toBeNull();
    },
    "an unused mark expires": () => {
      markReturn("/my/sessions", T0 + 1);
      expect(takeRestore("/my/sessions", T0 + 1 + MARK_TTL_MS + 1)).toBeNull();
    },
  }, async () => { await tearDown(); await setUp(); await setUp2(); }));
});

describe("storage failures never throw", () => {
  it("broken storage never throws", () => inTurn({
    "storage that throws on every access gives null results": () => {
      install({
        getItem() {
          throw new Error("SecurityError");
        },
        setItem() {
          throw new Error("QuotaExceededError");
        },
      });
      expect(() => recordNavigation("/my/sessions", "/my/session/a", T0)).not.toThrow();
      expect(() => markReturn("/my/sessions", T0)).not.toThrow();
      expect(originOf("/my/session/a", T0)).toBeNull();
      expect(takeRestore("/my/sessions", T0)).toBeNull();
    },
    "missing storage gives null results": () => {
      install(undefined);
      expect(() => recordNavigation("/my/sessions", "/my/session/a", T0)).not.toThrow();
      expect(originOf("/my/session/a", T0)).toBeNull();
      expect(takeRestore("/my/sessions", T0)).toBeNull();
    },
    "a getter that throws on sessionStorage itself is survived": () => {
      Object.defineProperty(g, "sessionStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError");
        },
      });
      expect(() => recordNavigation("/my/sessions", "/my/session/a", T0)).not.toThrow();
      expect(originOf("/my/session/a", T0)).toBeNull();
    },
    "corrupt stored JSON is treated as empty": () => {
      fake.setItem("ucc:return:v1", "{not json");
      expect(originOf("/my/session/a", T0)).toBeNull();
      recordNavigation("/my/sessions", "/my/session/a", T0);
      expect(originOf("/my/session/a", T0)).not.toBeNull();
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("pure helpers", () => {
  it("prune and pick honour the age and the limit", () => inTurn({
    "prune drops expired entries, then keeps the newest RETURN_MAX": () => {
      const map: Record<string, { at: number }> = { old: { at: T0 - RETURN_TTL_MS - 1 } };
      for (let i = 0; i < RETURN_MAX + 3; i++) map[`k${i}`] = { at: T0 - i };
      const out = prune(map, T0);
      expect(out.old).toBeUndefined();
      expect(Object.keys(out)).toHaveLength(RETURN_MAX);
      expect(out.k0).toBeDefined();
      expect(out[`k${RETURN_MAX + 2}`]).toBeUndefined();
    },
    "pick honours the TTL": () => {
      const map = { a: { at: T0 } };
      expect(pick(map, "a", T0 + RETURN_TTL_MS)).toEqual({ at: T0 });
      expect(pick(map, "a", T0 + RETURN_TTL_MS + 1)).toBeNull();
      expect(pick(map, "b", T0)).toBeNull();
    },
  }, async () => { await tearDown(); await setUp(); }));
});
