import { afterEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import useRegionDrag from "../useRegionDrag";
import { inTurn } from "../../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

describe("useRegionDrag without frame pixels", () => {
  it("falls back to the image's natural size, and measureImage overrides the layout read", async () => {
    const seen: { region: unknown }[] = [];
    const Harness = () => {
      const d = useRegionDrag({
        // A stage: no frame region, no pixels.
        geometry: { region: null, pixels: null },
        canSelect: true,
        onApply: (r) => seen.push({ region: r }),
        measureImage: () => ({ left: 0, top: 0, width: 500, height: 500 }),
      });
      return (
        <div
          data-view=""
          onPointerDown={(e) => d.onPointerDown(e, naturalImg)}
          onPointerMove={d.onPointerMove}
          onPointerUp={d.onPointerUp}
        />
      );
    };
    const naturalImg = { naturalWidth: 1000, naturalHeight: 1000 } as HTMLImageElement;
    const { container } = render(<Harness />);
    (globalThis as any).window.HTMLElement.prototype.scrollIntoView = () => {};
    const view = container.querySelector("[data-view]") as HTMLElement;
    const fire = (type: string, x: number, y: number) => {
      const e = new ((globalThis as any).window ?? globalThis).Event(type, { bubbles: true, cancelable: true });
      // The handler reads currentTarget for pointer capture: give the event one.
      for (const [k, v] of Object.entries({ clientX: x, clientY: y, button: 0, pointerId: 1, currentTarget: view })) Object.defineProperty(e, k, { configurable: true, value: v });
      return act(() => { view.dispatchEvent(e); });
    };
    // The target's rect: the painted image inside it (the view has no layout here).
    view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 500, right: 500, bottom: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    await fire("pointerdown", 100, 100);
    await fire("pointermove", 200, 200);
    await fire("pointerup", 200, 200);

    // 100 painted px of a 500px image of 1000 natural px = 200 image px, from 200 to 400.
    expect(seen[0]!.region).toEqual({ x: 200, y: 200, width: 200, height: 200 });
  });
});

/**
 * A stand-in for the frame image: a 1000x1000 rect for a 1000x1000 region, so
 * one painted px is one region unit and the expected numbers are readable.
 */
const geometry = { region: { x: 0, y: 0, width: 1000, height: 1000 }, pixels: { w: 1000, h: 1000 } };
const img = () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000, right: 1000, bottom: 1000, x: 0, y: 0, toJSON: () => ({}) }) }) as unknown as HTMLImageElement;
const target = { setPointerCapture: () => {}, releasePointerCapture: () => {} };
const pe = (x: number, y: number, extra: Record<string, unknown> = {}) =>
  ({ clientX: x, clientY: y, button: 0, pointerId: 1, preventDefault: () => {}, currentTarget: target, ...extra }) as unknown as React.PointerEvent;
const key = (k: string, shiftKey = false) => ({ key: k, shiftKey, preventDefault: () => {}, stopPropagation: () => {} }) as unknown as React.KeyboardEvent;

type Props = Parameters<typeof useRegionDrag>[0];
type Hook = ReturnType<typeof useRegionDrag>;

/** reshow-unit sets up the DOM; a harness component exposes the hook's result. */
async function setup(props: Partial<Props> = {}, { tap = true }: { tap?: boolean } = {}) {
  const applied: unknown[] = [];
  const announced: string[] = [];
  const tapped: unknown[] = [];
  const cancelled: number[] = [];
  const current = { current: null as unknown as Hook };
  const all: Props = {
    geometry,
    canSelect: true,
    onApply: (r) => applied.push(r),
    onAnnounce: (m) => announced.push(m),
    onCancel: () => cancelled.push(1),
    ...(tap ? { onTap: (at, grab) => tapped.push({ at, grab }) } : {}),
    ...props,
  };
  function Harness({ p }: { p: Props }) {
    current.current = useRegionDrag(p);
    return null;
  }
  await render(<Harness p={all} />);
  return { result: current, applied, announced, tapped, cancelled };
}

const press = async (h: Awaited<ReturnType<typeof setup>>, from: [number, number], to: [number, number], grab?: Parameters<Awaited<ReturnType<typeof setup>>["result"]["current"]["onPointerDown"]>[2]) => {
  await act(() => h.result.current.onPointerDown(pe(...from), img(), grab));
  await act(() => h.result.current.onPointerMove(pe(...to)));
  await act(() => h.result.current.onPointerUp(pe(...to)));
};

describe("useRegionDrag: the defaults do not change (D20)", () => {
  it("a drag creates the region, and the announcements are the old ones verbatim", async () => {
    const h = await setup();
    await press(h, [100, 100], [400, 300]);
    expect(h.applied).toEqual([{ x: 100, y: 100, width: 300, height: 200 }]);
    // Enter: the centred start
    await act(() => h.result.current.onKeyDown(key("Enter")));
    expect(h.result.current.draft).toEqual({ x: 250, y: 250, width: 500, height: 500 });
    expect(h.announced).toEqual(["Editing region. Region: 250,250 · 500×500"]);
    // arrows move by exactly 10 region units (REGION_STEP)
    await act(() => h.result.current.onKeyDown(key("ArrowRight")));
    expect(h.result.current.draft).toEqual({ x: 260, y: 250, width: 500, height: 500 });
    await act(() => h.result.current.onKeyDown(key("ArrowDown", true)));
    expect(h.result.current.draft).toEqual({ x: 260, y: 250, width: 500, height: 510 });
    // Esc cancels with the old announcement
    await act(() => h.result.current.onKeyDown(key("Escape")));
    expect(h.announced.at(-1)).toBe("Region selection cancelled.");
    expect(h.cancelled.length).toBe(1);
    expect(h.result.current.draft).toBeNull();
  });

  it("a 2px press applies nothing and calls no tap when onTap is not given", async () => {
    // No options at all: exactly what the desktop callers pass.
    const h = await setup({}, { tap: false });
    await press(h, [100, 100], [101, 101]);
    expect(h.applied).toEqual([]);
    expect(h.tapped).toEqual([]);
  });
});

describe("useRegionDrag: the new options", () => {
  it("onTap hears a 2px press, with and without a grab", async () => {
    const h = await setup();
    await press(h, [100, 100], [101, 101]);
    expect(h.tapped).toEqual([{ at: { x: 100, y: 100 }, grab: null }]);
    const note = { x: 50, y: 60, width: 200, height: 100 };
    await press(h, [100, 100], [101, 100], { from: note, handle: "move" });
    expect(h.tapped.at(-1)).toEqual({ at: { x: 100, y: 100 }, grab: { from: note, handle: "move" } });
    expect(h.applied).toEqual([]);
  });

  it("each option changes its own default: size, step, start and words", () => inTurn({
    "minSize grows the region on release (object and function)": async () => {
      const a = await setup({ minSize: { width: 120, height: 80 } });
      await press(a, [100, 100], [150, 120]);
      expect(a.applied).toEqual([{ x: 100, y: 100, width: 120, height: 80 }]);
      const b = await setup({ minSize: (r) => ({ width: r.width, height: 90 }) });
      await press(b, [100, 100], [200, 140]);
      expect(b.applied).toEqual([{ x: 100, y: 100, width: 100, height: 90 }]);
    },
    "step changes the arrow nudge": async () => {
      const h = await setup({ step: 25 });
      await act(() => h.result.current.onKeyDown(key("Enter")));
      await act(() => h.result.current.onKeyDown(key("ArrowRight")));
      expect(h.result.current.draft?.x).toBe(275);
    },
    "startRegion decides what Enter starts": async () => {
      const h = await setup({ startRegion: () => ({ x: 10, y: 20, width: 30, height: 40 }) });
      await act(() => h.result.current.onKeyDown(key("Enter")));
      expect(h.result.current.draft).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    },
    "labels replaces the two announcements": async () => {
      const h = await setup({ labels: { editing: (r) => `Moving note ${r.width}x${r.height}.`, cancelled: "Note unchanged." } });
      await act(() => h.result.current.onKeyDown(key("Enter")));
      expect(h.announced).toEqual(["Moving note 500x500."]);
      await act(() => h.result.current.onKeyDown(key("Escape")));
      expect(h.announced.at(-1)).toBe("Note unchanged.");
    },
  }, tearDown));

  it("grab moves and resizes stay inside the image", () => inTurn({
    "a grab move and a grab handle give moveRegion / resizeRegion results": async () => {
      const note = { x: 200, y: 200, width: 300, height: 200 };
      const move = await setup();
      await press(move, [300, 300], [350, 330], { from: note, handle: "move" });
      expect(move.applied).toEqual([{ x: 250, y: 230, width: 300, height: 200 }]);
      const se = await setup();
      await press(se, [500, 400], [550, 430], { from: note, handle: "se" });
      expect(se.applied).toEqual([{ x: 200, y: 200, width: 350, height: 230 }]);
      // the opposite corner is untouched, and a grab never creates a new region
      const nw = await setup();
      await press(nw, [200, 200], [260, 240], { from: note, handle: "nw" });
      expect(nw.applied).toEqual([{ x: 260, y: 240, width: 240, height: 160 }]);
      // the draft during a grab starts at the grabbed region, not a fresh box
      const live = await setup();
      await act(() => live.result.current.onPointerDown(pe(300, 300), img(), { from: note, handle: "move" }));
      expect(live.result.current.draft).toEqual(note);
    },
    "a grab cannot leave the image or flip": async () => {
      const note = { x: 900, y: 900, width: 100, height: 100 };
      const h = await setup({ minSize: { width: 50, height: 50 } });
      await press(h, [950, 950], [0, 0], { from: note, handle: "se" });
      expect(h.applied).toEqual([{ x: 900, y: 900, width: 50, height: 50 }]);
      // a move dragged past the right edge stops flush with it, size unchanged
      const out = await setup();
      await press(out, [250, 250], [1200, 280], { from: { x: 200, y: 200, width: 100, height: 100 }, handle: "move" });
      // x stops at the right edge; y keeps the 30px of travel
      expect(out.applied).toEqual([{ x: 900, y: 230, width: 100, height: 100 }]);
    },
  }, tearDown));
});
