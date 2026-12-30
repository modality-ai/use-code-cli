import { describe, expect, it } from "bun:test";
import { RENDER_BATCH, RENDER_WINDOW, entryKey, windowStart } from "../transcript-window";
import { SSR_TAIL_ENTRIES } from "../session-data";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

const list = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: from + i }));

describe("transcript window", () => {
  it("window is 100, batch 100, and never smaller than the SSR tail (no hydration change)", () => {
    expect(RENDER_WINDOW).toBe(100);
    expect(RENDER_BATCH).toBe(100);
    expect(RENDER_WINDOW).toBeGreaterThanOrEqual(SSR_TAIL_ENTRIES);
  });

  it("entryKey: transcript id first, absolute index fallback", () => {
    expect(entryKey({ id: 7 }, 3)).toBe("id-7");
    expect(entryKey({ id: 0 }, 3)).toBe("id-0");
    expect(entryKey({}, 3)).toBe("i-3");
    expect(entryKey(null, 4)).toBe("i-4");
  });

  it("the window: newest by default, kept on appends, moved back by 'show earlier'", () => inTurn({
    "defaults to the newest window, or everything when shorter": () => {
      expect(windowStart(list(0, 921), null)).toBe(821);
      expect(windowStart(list(0, 50), null)).toBe(0);
      expect(windowStart([], null)).toBe(0);
    },
    "a snapshot replacing the SSR tail still mounts the newest window": () => {
      // Pinned on the SSR tail's oldest row (id 871): capped to the default.
      expect(windowStart(list(0, 921), "id-871")).toBe(821);
    },
    "appends grow the window instead of sliding it": () => {
      expect(windowStart(list(0, 950), "id-821")).toBe(821);
    },
    "show earlier = pin moved back": () => {
      expect(windowStart(list(0, 921), "id-721")).toBe(721);
      expect(windowStart(list(0, 921), "id-0")).toBe(0);
    },
    "a pin that vanished falls back to the default window": () => {
      expect(windowStart(list(500, 921), "id-10")).toBe(321);
    },
  }));

});
