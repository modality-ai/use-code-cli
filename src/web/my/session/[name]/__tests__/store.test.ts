import { describe, expect, it } from "bun:test";
import { onlineEmoji, reducer, statusEmoji } from "../store";
import type { SessionState } from "../store";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

describe("reducer", () => {
  it("merges a partial state into a new one, without the action's type", () => inTurn({
    "returns initial state when no changes": () => {
      const state: SessionState = { name: "", online: false, status: "idle" };
      expect(reducer(state, {})).toEqual(state);
    },
    "merges partial state": () => {
      const state: SessionState = { name: "s1", online: false, status: "idle" };
      expect(reducer(state, { online: true })).toEqual({ name: "s1", online: true, status: "idle" });
    },
    "updates status": () => {
      const state: SessionState = { name: "s1", online: true, status: "idle" };
      expect(reducer(state, { status: "busy" })).toEqual({ name: "s1", online: true, status: "busy" });
    },
    "updates name": () => {
      const state: SessionState = { name: "", online: false, status: "idle" };
      expect(reducer(state, { name: "abc" })).toEqual({ name: "abc", online: false, status: "idle" });
    },
    "does not mutate original state": () => {
      const state: SessionState = { name: "s1", online: false, status: "idle" };
      const next = reducer(state, { online: true });
      expect(state.online).toBe(false);
      expect(next).not.toBe(state);
    },
    "ignores type field": () => {
      const state: SessionState = { name: "s1", online: false, status: "idle" };
      expect(reducer(state, { type: "SET", online: true } as any)).toEqual({ name: "s1", online: true, status: "idle" });
    },
    "handles null/undefined action gracefully": () => {
      const state: SessionState = { name: "s1", online: false, status: "idle" };
      expect(reducer(state, null as any)).toEqual(state);
    },
  }));

});

describe("statusEmoji", () => {
  it("one emoji per status, with a fallback", () => inTurn({
    "maps idle": () => {
      expect(statusEmoji("idle")).toBe("💤");
    },
    "maps busy": () => {
      expect(statusEmoji("busy")).toBe("💻");
    },
    "maps waiting": () => {
      expect(statusEmoji("waiting")).toBe("✋");
    },
    "maps active": () => {
      expect(statusEmoji("active")).toBe("🟢");
    },
    "falls back for unknown": () => {
      expect(statusEmoji("foo")).toBe("⚪");
    },
  }));
});

describe("onlineEmoji", () => {
  it("online and offline", () => inTurn({
    "online true": () => {
      expect(onlineEmoji(true)).toBe("🟢");
    },
    "online false": () => {
      expect(onlineEmoji(false)).toBe("🔴");
    },
  }));
});
