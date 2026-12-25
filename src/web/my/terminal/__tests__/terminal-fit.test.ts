import { describe, expect, it } from "bun:test";
import {
  createFrameScheduler,
  createTrailingDebounce,
  keyboardOpen,
  MIN_TERMINAL_HEIGHT,
  terminalHeight,
  visibleHeight,
} from "../terminal-fit";

describe("visibleHeight", () => {
  it("is the visual viewport's height: the iOS keyboard and toolbars shrink it, 100vh does not", () => {
    expect(visibleHeight(844, { height: 844, scale: 1 })).toBe(844);
    expect(visibleHeight(844, { height: 508, scale: 1 })).toBe(508);
  });

  it("falls back to the layout height without a visual viewport, or with a broken one", () => {
    expect(visibleHeight(800, null)).toBe(800);
    expect(visibleHeight(800, { height: NaN })).toBe(800);
    expect(visibleHeight(800, { height: 0 })).toBe(800);
  });

  it("ignores pinch-zoom: a zoomed viewport must not shrink the terminal or resize the PTY", () => {
    expect(visibleHeight(844, { height: 422, scale: 2 })).toBe(844);
  });
});

describe("keyboardOpen", () => {
  it("only when the visual viewport is much shorter than the layout one", () => {
    expect(keyboardOpen(844, { height: 508, scale: 1 })).toBe(true);
    // Safari's toolbar collapsing is a few dozen px, not a keyboard.
    expect(keyboardOpen(844, { height: 790, scale: 1 })).toBe(false);
    expect(keyboardOpen(800, null)).toBe(false);
  });
});

describe("terminalHeight", () => {
  it("desktop: the rest of the window below the box's top", () => {
    expect(terminalHeight({ innerHeight: 800, vv: { height: 800, scale: 1 }, top: 52 })).toBe(748);
  });

  it("iPhone portrait: keeps the home-indicator inset clear", () => {
    expect(terminalHeight({ innerHeight: 844, vv: { height: 844, scale: 1 }, top: 112, insetBottom: 34 })).toBe(698);
  });

  it("keyboard open: fits above the keyboard, and the covered inset is not reserved", () => {
    expect(terminalHeight({ innerHeight: 844, vv: { height: 508, scale: 1 }, top: 112, insetBottom: 34 })).toBe(396);
  });

  it("never below the minimum; fractional px floor", () => {
    expect(terminalHeight({ innerHeight: 300, vv: { height: 200 }, top: 150 })).toBe(MIN_TERMINAL_HEIGHT);
    expect(terminalHeight({ innerHeight: 800.7, top: 52.2 })).toBe(748);
  });
});

describe("createFrameScheduler", () => {
  it("runs once per frame however many events ask", () => {
    const frames: (() => void)[] = [];
    let runs = 0;
    const s = createFrameScheduler(() => runs++, (cb) => frames.push(cb), () => {});
    s.schedule();
    s.schedule();
    s.schedule();
    expect(frames).toHaveLength(1);
    frames[0]!();
    expect(runs).toBe(1);
    s.schedule();
    expect(frames).toHaveLength(2);
  });

  it("dispose cancels a pending frame", () => {
    const cancelled: number[] = [];
    const s = createFrameScheduler(() => {}, () => 7, (id) => cancelled.push(id));
    s.schedule();
    s.dispose();
    expect(cancelled).toEqual([7]);
  });
});

describe("createTrailingDebounce", () => {
  function clock() {
    let now = 0;
    let seq = 0;
    const timers = new Map<number, { at: number; cb: () => void }>();
    return {
      set: (cb: () => void, ms: number) => {
        timers.set(++seq, { at: now + ms, cb });
        return seq;
      },
      clear: (id: unknown) => void timers.delete(id as number),
      advance(ms: number) {
        now += ms;
        for (const [id, t] of [...timers]) {
          if (t.at <= now) {
            timers.delete(id);
            t.cb();
          }
        }
      },
    };
  }

  it("sends only the settled size after a burst of re-fits", () => {
    const c = clock();
    const sent: [number, number][] = [];
    const d = createTrailingDebounce((cols: number, rows: number) => sent.push([cols, rows]), 120, c.set, c.clear);
    d.call(80, 40);
    c.advance(16);
    d.call(80, 32);
    c.advance(16);
    d.call(80, 24);
    c.advance(119);
    expect(sent).toEqual([]);
    c.advance(1);
    expect(sent).toEqual([[80, 24]]);
  });

  it("dispose drops a pending send", () => {
    const c = clock();
    const sent: number[] = [];
    const d = createTrailingDebounce((n: number) => sent.push(n), 120, c.set, c.clear);
    d.call(1);
    d.dispose();
    c.advance(500);
    expect(sent).toEqual([]);
  });
});
