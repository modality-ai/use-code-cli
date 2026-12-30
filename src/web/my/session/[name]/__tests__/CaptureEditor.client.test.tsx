import { afterEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import CaptureEditor, { fitScale, type CaptureSave } from "../CaptureEditor.client";
import type { CaptureData } from "../SelectorPickerModel";
import { NOTE_FAMILY, NOTE_FONT, NOTE_HALO, NOTE_HALO_COLOR, NOTE_PAD, wrapLines, type EditMarks, type TextMark } from "../capture-edit-model";
import { takeTimersOf } from "../../../../../lib/__tests__/own-timers";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

const win = () => (globalThis as any).window ?? globalThis;

const capture = (pixels = { width: 2000, height: 1000 }): CaptureData => ({
  path: "/u/see-1.png",
  url: "/my/api/upload-list/see-1.png",
  marker: "[image: /u/see-1.png]",
  mode: "page",
  pixels,
});

/** Give the stage a real size in jsdom (it has no layout). */
function sizeStage(container: HTMLElement, w: number, h: number) {
  const stage = container.querySelector("[data-editor-stage]") as HTMLElement;
  Object.defineProperties(stage, {
    clientWidth: { configurable: true, get: () => w },
    clientHeight: { configurable: true, get: () => h },
  });
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
  return stage;
}

const flush = () => act(async () => {});

function setup(w = 800, h = 600) {
  const onCancel = mock(() => {});
  const onDone = mock(() => {});
  const onMarksChange = mock((_next: EditMarks) => {});
  const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={onCancel} onDone={onDone} onMarksChange={onMarksChange} />);
  const stage = sizeStage(r.container, w, h);
  return { ...r, stage, onCancel, onDone, onMarksChange };
}

/** happy-dom has no layout and no ResizeObserver: the stage is measured on a resize event. */
const measure = () => act(() => { win().dispatchEvent(new (win().Event)("resize")); });

/**
 * happy-dom's WheelEvent drops modifier keys, so they are set on the event
 * itself before dispatch (the handler reads ctrlKey / metaKey).
 */
function wheelOn(stage: HTMLElement, opts: { deltaY: number; deltaX?: number; ctrlKey?: boolean; metaKey?: boolean }) {
  const { ctrlKey, metaKey, ...init } = opts;
  const e = new (win().WheelEvent)("wheel", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(e, "ctrlKey", { value: !!ctrlKey });
  Object.defineProperty(e, "metaKey", { value: !!metaKey });
  return act(() => { stage.dispatchEvent(e); });
}

const canvasOf = (container: HTMLElement) => container.querySelector("[data-editor-canvas]") as HTMLCanvasElement;
const zoomText = (container: HTMLElement) => container.querySelector("[data-editor-zoom]")!.textContent;

describe("CaptureEditor shell (D16: the canvas is stage-sized)", () => {
  it("the canvas backing store is stage px x devicePixelRatio, also after a resize", () => inTurn({
    "sizes the canvas backing store to stage px x devicePixelRatio": async () => {
      const { container } = setup(800, 600);
      await measure();
      await flush();
      const dpr = win().devicePixelRatio || 1;
      expect(canvasOf(container).width).toBe(Math.round(800 * dpr));
      expect(canvasOf(container).height).toBe(Math.round(600 * dpr));
      expect(canvasOf(container).style.width).toBe("800px");
    },
    "updates the canvas when the stage resizes": async () => {
      const { container, stage } = setup(800, 600);
      await measure();
      await flush();
      Object.defineProperties(stage, {
        clientWidth: { configurable: true, get: () => 400 },
        clientHeight: { configurable: true, get: () => 300 },
      });
      await measure();
      await flush();
      const dpr = win().devicePixelRatio || 1;
      expect(canvasOf(container).width).toBe(Math.round(400 * dpr));
      expect(canvasOf(container).height).toBe(Math.round(300 * dpr));
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor zoom", () => {
  it("wheel and keys zoom within 1x-8x and back to 100%; a plain wheel pans", () => inTurn({
    "ctrl+wheel zooms within 1x-8x, Fit returns to 100%, plain wheel pans": async () => {
      const { container, stage } = setup(800, 600);
      await measure();
      await flush();
      expect(zoomText(container)).toBe("Fit");
      await wheelOn(stage, { deltaY: -100, ctrlKey: true });
      const zoomed = parseInt(zoomText(container)!);
      expect(zoomed).toBeGreaterThan(100);
      expect(zoomed).toBeLessThanOrEqual(800);
      // many steps stay clamped to 8x
      for (let i = 0; i < 40; i++) await wheelOn(stage, { deltaY: -100, ctrlKey: true });
      expect(zoomText(container)).toBe("800%");
      // and never below 1x (fit): the editor's own floor, not the picker's 25%
      for (let i = 0; i < 80; i++) await wheelOn(stage, { deltaY: 100, metaKey: true });
      expect(zoomText(container)).toBe("Fit");
      await act(() => {
        (container.querySelector("[data-editor-fit]") as HTMLButtonElement).click();
      });
      expect(zoomText(container)).toBe("Fit");
      await wheelOn(stage, { deltaY: -100, deltaX: 20 });
      expect(zoomText(container)).toBe("Fit");
    },
    "+ / - / 0 keys step and reset the zoom": async () => {
      const { container, stage } = setup(800, 600);
      await measure();
      await flush();
      const key = (k: string) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: k })); });
      await key("+");
      expect(parseInt(zoomText(container)!)).toBeGreaterThan(100);
      await key("-");
      expect(zoomText(container)).toBe("Fit");
      await key("+");
      await key("0");
      expect(zoomText(container)).toBe("Fit");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("pan is clamped to [0, overflow]: the image never leaves its edge", async () => {
    // A tall capture in a short stage: 5000 x 0.4 = 2000 display px in 600 -> overflow 1400.
    const onCancel = mock(() => {});
    const onDone = mock((_save: CaptureSave) => {});
    const onMarksChange = mock((_next: EditMarks) => {});
    const r = render(<CaptureEditor original={capture({ width: 2000, height: 5000 })} marks={{ marks: [] }} onCancel={onCancel} onDone={onDone} onMarksChange={onMarksChange} />);
    const stage = sizeStage(r.container, 800, 600);
    await measure();
    await flush();
    const imgTop = () => (r.container.querySelector("[data-capture-editor] img") as HTMLImageElement).style.top;
    const imgLeft = () => (r.container.querySelector("[data-capture-editor] img") as HTMLImageElement).style.left;
    // Plain wheel pans. Far past the bottom edge: clamped to the overflow, not past it.
    await wheelOn(stage, { deltaY: 5000 });
    expect(imgTop()).toBe("-1400px");
    // And far past the top edge: back to 0, never pushed the other way.
    await wheelOn(stage, { deltaY: -9000 });
    expect(imgTop()).toBe("0px");
    // Horizontally there is no overflow (fit-to-width), so x is clamped to 0.
    await wheelOn(stage, { deltaY: 0, deltaX: 800 });
    expect(imgLeft()).toBe("0px");
  });

});

describe("CaptureEditor keyboard and footer", () => {
  it("T28: focusing the editor's stage on open does not steal focus from a note input", async () => {
    await withMockCtx(async () => {
      const { stage, container } = setup();
      expect(document.activeElement).toBe(stage);
      await measure();
      await flush();
      await act(() => { (container.querySelector('[data-tool="text"]') as HTMLButtonElement).click(); });
      await clickStage(stage, 120, 200);
      await flush();
      const input = noteInput();
      expect(input).toBeTruthy();
      expect(document.activeElement).toBe(input);
    });
  });

  it("Esc and Cancel cancel, Cmd/Ctrl+Enter is Done", () => inTurn({
    "Esc calls onCancel, Cmd/Ctrl+Enter calls onDone": async () => {
      const { stage, onCancel, onDone } = setup();
      await flush();
      const key = (init: KeyboardEventInit) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, ...init })); });
      await key({ key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledTimes(0);
      await key({ key: "Enter", metaKey: true });
      await key({ key: "Enter", ctrlKey: true });
      expect(onDone).toHaveBeenCalledTimes(2);
      await key({ key: "Enter" });
      expect(onDone).toHaveBeenCalledTimes(2);
    },
    "Cancel calls onCancel from the footer": async () => {
      const { container, onCancel } = setup();
      await flush();
      await act(() => { (container.querySelector("[data-editor-cancel]") as HTMLButtonElement).click(); });
      expect(onCancel).toHaveBeenCalledTimes(1);
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor stage height (§3h, fix A)", () => {
  const has = (el: Element | null, cls: string) => {
    if (!el) return false;
    const c = el.getAttribute("class") ?? "";
    // Tailwind arbitrary values keep their brackets; a plain token must match whole.
    return cls.includes("[") || cls.includes("/") ? c.includes(cls) : c.split(" ").includes(cls);
  };
  it("fills the editor: flex-1 root, a growing stage with a real min-height", async () => {
    const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
    await measure();
    await flush();
    const root = r.container.querySelector("[data-capture-editor]");
    const stage = r.container.querySelector("[data-editor-stage]");
    expect(has(root, "flex-1")).toBe(true);
    expect(has(stage, "flex-1") || has(stage, "flex-auto")).toBe(true);
    // A1: the floor lives in style, and no min-h-0 fights it in the class list
    // A1/F(a): shrinkable, with the floor capped at the space so the status row fits.
    expect(has(stage, "min-h-0")).toBe(true);
    expect((stage as HTMLElement).style.minHeight).toBe("min(60%, 100%)");
  });
});

describe("CaptureEditor second-pass fixes", () => {
  it("the stage has a floor, shrinks under it, and the status row follows it", () => inTurn({
    "A1/A3: the stage floor is in style, capped on the sheet at half the viewport": async () => {
      const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
      await measure();
      await flush();
      const stage = r.container.querySelector("[data-editor-stage]") as HTMLElement;
      // desktop: 60% of the editor, never more than all of it
      expect(stage.style.minHeight).toBe("min(60%, 100%)");
      expect((stage.getAttribute("class") ?? "").split(" ")).toContain("min-h-0");
    },
    "(a) the status row is the stage's next sibling, and the stage can shrink under its floor": async () => {
      const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
      await measure();
      await flush();
      const stage = r.container.querySelector("[data-editor-stage]") as HTMLElement;
      const status = r.container.querySelector("[data-editor-status]") as HTMLElement;
      // Nothing between them: the 28px row is laid out right after the stage.
      expect((stage.nextElementSibling as HTMLElement)?.outerHTML.slice(0, 200)).toBe(status.outerHTML.slice(0, 200));
      // The floor can never exceed the space, and min-h-0 lets the flex item shrink.
      expect(stage.style.minHeight).toBe("min(60%, 100%)");
      expect((stage.getAttribute("class") ?? "").split(" ")).toContain("min-h-0");
      expect((stage.getAttribute("class") ?? "").split(" ")).toContain("min-w-0");
      expect(status.className).toContain("shrink-0");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Done is filled, with AA contrast in both themes", () => inTurn({
    "(b) Done is filled: its own classes, with no bg-surface to win by CSS order": async () => {
      const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
      await measure();
      await flush();
      const done = r.container.querySelector("[data-editor-done]") as HTMLElement;
      const cls = (done.getAttribute("class") ?? "").split(" ");
      expect(cls).toContain("bg-accent-collaboration");
      expect(cls).toContain("border-accent-collaboration");
      // F14: the ink is the theme's accent ink (white in light, dark in dark), not
      // a fixed white that fails AA on the light dark-mode accent.
      expect(cls).toContain("text-accent-ink");
      expect(cls).not.toContain("text-white");
      // The bug: BTN's bg-surface/border-border came later in the CSS and won.
      expect(cls).not.toContain("bg-surface");
      expect(cls).not.toContain("border-border");
    },
    "F14: the accent/ink pair is at WCAG AA (4.5:1) in BOTH themes": () => {
      // The tokens as index.css declares them, read from the sheet itself.
      const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../../styles/index.css"), "utf8");
      const token = (name: string, block = css) => block.match(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1]?.toLowerCase();
      const dark = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
      const pairs = [
        { theme: "light", bg: token("accent-collaboration"), fg: token("accent-ink") },
        { theme: "dark", bg: token("accent-collaboration", dark), fg: token("accent-ink", dark) },
      ];
      const luminance = (hex: string) => {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      for (const { theme, bg, fg } of pairs) {
        expect(bg, `${theme} accent`).toBeTruthy();
        expect(fg, `${theme} ink`).toBeTruthy();
        const [hi, lo] = [luminance(bg!), luminance(fg!)].sort((a, b) => b - a) as [number, number];
        const ratio = (hi + 0.05) / (lo + 0.05);
        expect(ratio, `${theme}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("B1: the inline note input is 16 CSS px on a narrow stage (fit 0.31)", async () => {
    // 2000px wide in a 620px stage: fit 0.31
    const onCancel = mock(() => {});
    const onDone = mock((_save: CaptureSave) => {});
    const onMarksChange = mock((_next: EditMarks) => {});
    const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={onCancel} onDone={onDone} onMarksChange={onMarksChange} />);
    const stage = sizeStage(r.container, 620, 600);
    await measure();
    await flush();
    const key = (init: KeyboardEventInit) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, ...init })); });
    await key({ key: "t" });
    // A click on the image with the Text tool: the tap opens the note (on release).
    await pointer(stage, "pointerdown", { id: 1, x: 100, y: 200 });
    await pointer(stage, "pointerup", { id: 1, x: 100, y: 200 });
    await flush();
    const input = document.querySelector("[data-note-input]") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.style.fontSize).toBe("16px");
  });

  it("C1: pointercancel repaints the canvas (no ghost stroke)", async () => {
    await withMockCtx(async (ctx) => {
      const { stage } = editor();
      await measure();
      await flush();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
      await pointer(stage, "pointermove", { id: 1, x: 140, y: 100 });
      ctx.calls.length = 0;
      await pointer(stage, "pointercancel", { id: 1, x: 140, y: 100 });
      // draw() clears and repaints the committed marks
      expect(ctx.calls.some((c) => c.op === "clearRect")).toBe(true);
    });
  });

  it("E1: zoom in/out/in at the cursor does not jump and stays clamped", async () => {
    const r = render(<CaptureEditor original={capture({ width: 2000, height: 5000 })} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
    const stage = sizeStage(r.container, 800, 600);
    await measure();
    await flush();
    const img = () => r.container.querySelector("[data-capture-editor] img") as HTMLImageElement;
    const pos = () => ({ left: img().style.left, top: img().style.top });
    await wheelOn(stage, { deltaY: -300, ctrlKey: true });
    const in1 = pos();
    await wheelOn(stage, { deltaY: 300, ctrlKey: true });
    await wheelOn(stage, { deltaY: -300, ctrlKey: true });
    // back to the same zoom from the same place: the same offset, no drift
    expect(pos()).toEqual(in1);
    // and never past the edge
    expect(parseFloat(img().style.top)).toBeLessThanOrEqual(0);
    expect(parseFloat(img().style.top)).toBeGreaterThanOrEqual(-(5000 * 0.4 * 8 - 600));
  });
});

describe("fitScale", () => {
  it("is display px per image px at fit-to-width", () => {
    expect(fitScale(2000, 800)).toBe(0.4);
    expect(fitScale(800, 800)).toBe(1);
  });
});

// ---- 3b: Draw strokes, Undo, Clear all -------------------------------------

/** A mock 2d context that records the stroke calls, since happy-dom has no canvas. */
function mockCtx() {
  const calls: { op: string; args: unknown[] }[] = [];
  const ctx = {
    calls,
    setTransform: (...a: unknown[]) => calls.push({ op: "setTransform", args: a }),
    clearRect: (...a: unknown[]) => calls.push({ op: "clearRect", args: a }),
    save: () => calls.push({ op: "save", args: [] }),
    restore: () => calls.push({ op: "restore", args: [] }),
    translate: (...a: unknown[]) => calls.push({ op: "translate", args: a }),
    // F8: a note is painted in image px under scale(s, s), never at the stage scale.
    scale: (...a: unknown[]) => calls.push({ op: "scale", args: a }),
    beginPath: () => calls.push({ op: "beginPath", args: [] }),
    moveTo: (...a: unknown[]) => calls.push({ op: "moveTo", args: a }),
    lineTo: (...a: unknown[]) => calls.push({ op: "lineTo", args: a }),
    stroke: () => calls.push({ op: "stroke", args: [ctx.strokeStyle, ctx.lineWidth] }),
    // F8: notes are painted on the canvas too (paintNote), so the mock has its surface.
    arcTo: (...a: unknown[]) => calls.push({ op: "arcTo", args: a }),
    closePath: () => calls.push({ op: "closePath", args: [] }),
    fill: () => calls.push({ op: "fill", args: [ctx.fillStyle] }),
    // The font is recorded WITH each text: a note must be drawn at its own
    // image-px font whatever the stage scale (F8).
    fillText: (...a: unknown[]) => calls.push({ op: "fillText", args: [...a, ctx.font] }),
    // Like a real font, every glyph advances by a whole number of px and the
    // width follows the font size set before it - not exactly proportional, so
    // a wrap done at the stage scale differs from the image-px one (F8).
    measureText: (t: string) => ({ width: t.length * Math.round((parseFloat(/(\d+(?:\.\d+)?)px/.exec(String(ctx.font))?.[1] ?? "16")) * 0.5) }),
    font: "",
    fillStyle: "#000",
    textBaseline: "alphabetic",
    lineCap: "butt",
    lineJoin: "miter",
    lineWidth: 1,
    strokeStyle: "#000",
  };
  return ctx;
}

/** The args of every recorded call of one canvas op, in order. */
const painted = (ctx: ReturnType<typeof mockCtx>, op: string) => ctx.calls.filter((c) => c.op === op).map((c) => c.args);

/** The index where the last paint began (each paint starts by clearing). */
const lastPaint = (calls: { op: string; args: unknown[] }[]) => {
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i]!.op === "clearRect") return i;
  return 0;
};

/** Install the mock context on the canvas prototype for one test. */
function withMockCtx(run: (ctx: ReturnType<typeof mockCtx>) => Promise<void>) {
  const ctx = mockCtx();
  const proto = win().HTMLCanvasElement.prototype;
  const saved = Object.getOwnPropertyDescriptor(proto, "getContext");
  Object.defineProperty(proto, "getContext", { configurable: true, value: () => ctx });
  return run(ctx).finally(() => {
    if (saved) Object.defineProperty(proto, "getContext", saved);
    else delete proto.getContext;
  });
}

function editor() {
  const onCancel = mock(() => {});
  const onDone = mock((_save: CaptureSave) => {});
  const onMarksChange = mock((_next: EditMarks) => {});
  const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={onCancel} onDone={onDone} onMarksChange={onMarksChange} />);
  const stage = sizeStage(r.container, 800, 600);
  return {
    ...r,
    stage,
    onCancel,
    onDone,
    onMarksChange,
    // F8: notes paint on the canvas, so the recording context is how a test sees
    // them. Read lazily: only the tests inside withMockCtx install one.
    get ctx() {
      return win().HTMLCanvasElement.prototype.getContext("2d") as ReturnType<typeof mockCtx>;
    },
  };
}

/** A pointer event with an explicit type: happy-dom drops some init fields. */
function pointer(stage: HTMLElement, type: string, p: { id: number; x: number; y: number; pointerType?: string }) {
  const e = new (win().Event)(type, { bubbles: true, cancelable: true });
  for (const [k, v] of Object.entries({ pointerId: p.id, clientX: p.x, clientY: p.y, pointerType: p.pointerType ?? "mouse", button: 0 })) {
    Object.defineProperty(e, k, { configurable: true, value: v });
  }
  return act(() => { stage.dispatchEvent(e); });
}

const drag = async (stage: HTMLElement, pts: { x: number; y: number }[], type = "mouse") => {
  await pointer(stage, "pointerdown", { id: 1, ...pts[0]!, pointerType: type });
  for (const p of pts.slice(1)) await pointer(stage, "pointermove", { id: 1, ...p, pointerType: type });
  await pointer(stage, "pointerup", { id: 1, ...pts[pts.length - 1]!, pointerType: type });
};

describe("CaptureEditor draw (3b)", () => {
  it("a drag commits one pen mark with >= 2 points in image px and calls onMarksChange", async () => {
    await withMockCtx(async () => {
      const { stage, onMarksChange, container } = editor();
      await measure();
      await flush();
      // fit = 800 / 2000 = 0.4 at zoom 1: 40 client px = 100 image px.
      // The image (800x400 display px) is centred in the 600px stage: y offset 100.
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      expect(onMarksChange).toHaveBeenCalledTimes(1);
      const sent = onMarksChange.mock.calls[0]![0] as unknown as { marks: { type: string; pts: { x: number; y: number }[] }[] };
      expect(sent.marks).toHaveLength(1);
      expect(sent.marks[0]!.type).toBe("pen");
      expect(sent.marks[0]!.pts.length).toBeGreaterThanOrEqual(2);
      expect(sent.marks[0]!.pts[0]).toEqual({ x: 250, y: 100 });
      expect(container.querySelector("[data-editor-count]")!.textContent).toBe("1 mark");
      expect((container.querySelector("[data-editor-done]") as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("a tap or a second pointer leaves no mark", () => inTurn({
    "a tap under TAP_SLOP adds no mark": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange, container } = editor();
        await measure();
        await flush();
        await drag(stage, [{ x: 100, y: 100 }, { x: 105, y: 103 }]);
        await flush();
        expect(onMarksChange).toHaveBeenCalledTimes(0);
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
      });
    },
    "a second pointer cancels the stroke: no mark, no Undo entry": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange, container } = editor();
        await measure();
        await flush();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
        await pointer(stage, "pointermove", { id: 1, x: 140, y: 100 });
        await pointer(stage, "pointerdown", { id: 2, x: 200, y: 200 });
        await pointer(stage, "pointermove", { id: 1, x: 160, y: 100 });
        await pointer(stage, "pointerup", { id: 2, x: 200, y: 200 });
        await pointer(stage, "pointerup", { id: 1, x: 160, y: 100 });
        await flush();
        expect(onMarksChange).toHaveBeenCalledTimes(0);
        expect((container.querySelector("[data-editor-undo]") as HTMLButtonElement).disabled).toBe(true);
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Undo removes the last mark, Clear all is one step, also after the marks prop changes", () => inTurn({
    "Undo removes the last mark; Clear all removes all and one Undo restores them all": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange, container } = editor();
        await measure();
        await flush();
        await drag(stage, [{ x: 100, y: 100 }, { x: 140, y: 100 }]);
        await drag(stage, [{ x: 200, y: 200 }, { x: 240, y: 200 }]);
        await flush();
        const undoBtn = container.querySelector("[data-editor-undo]") as HTMLButtonElement;
        const clearBtn = container.querySelector("[data-editor-clear]") as HTMLButtonElement;
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("2 marks");
        await act(() => undoBtn.click());
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("1 mark");
        await act(() => clearBtn.click());
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
        expect(clearBtn.disabled).toBe(true);
        await act(() => undoBtn.click());
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("1 mark");
        // every committed change reached the parent: 2 strokes, undo, clear, undo
        expect(onMarksChange).toHaveBeenCalledTimes(5);
      });
    },
    "Undo still works after a commit that changed the marks prop (the adopt effect does not reset the past)": async () => {
      await withMockCtx(async () => {
        const onCancel = mock(() => {});
        const onDone = mock((_save: CaptureSave) => {});
        const onMarksChange = mock((_next: EditMarks) => {});
        const element = (m: EditMarks) => <CaptureEditor original={capture()} marks={m} onCancel={onCancel} onDone={onDone} onMarksChange={onMarksChange} />;
        const r = render(element({ marks: [] }));
        const stage = sizeStage(r.container, 800, 600);
        await measure();
        await flush();
        // Echo every commit back as a NEW prop object, exactly like the picker's parent.
        const echo = async () => {
          await flush();
          const last = onMarksChange.mock.calls.at(-1)?.[0] as EditMarks | undefined;
          // A NEW wrapper around the SAME marks array, as the picker's state does.
          if (last) r.rerender(element({ marks: last.marks }));
          await flush();
        };
        await drag(stage, [{ x: 100, y: 100 }, { x: 140, y: 100 }]);
        await echo();
        await drag(stage, [{ x: 200, y: 200 }, { x: 240, y: 200 }]);
        await echo();
        const count = () => r.container.querySelector("[data-editor-count]")!.textContent;
        const undoBtn = r.container.querySelector("[data-editor-undo]") as HTMLButtonElement;
        expect(count()).toBe("2 marks");
        expect(undoBtn.disabled).toBe(false);
        await act(() => undoBtn.click());
        expect(count()).toBe("1 mark");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("draws the halo before the colour", async () => {
    await withMockCtx(async (ctx) => {
      const { stage } = editor();
      await measure();
      await flush();
      ctx.calls.length = 0;
      await drag(stage, [{ x: 100, y: 100 }, { x: 140, y: 100 }]);
      await flush();
      // The live pass draws the in-progress stroke too (§3b), so the committed
      // redraw is the last pair: halo first, then the colour.
      const strokes = ctx.calls.filter((c) => c.op === "stroke").map((c) => c.args).slice(-2);
      expect(strokes.length).toBe(2);
      expect(strokes[0]![0]).toBe("rgba(0,0,0,.55)");
      expect(strokes[1]![0]).toBe("#ff4d4f");
      // D6: 4px is the SCREEN width, so at fit 0.4 the drawn line is 4, not 1.6
      expect(strokes[0]![1]).toBeCloseTo(6, 6);
      expect(strokes[1]![1]).toBeCloseTo(4, 6);
    });
  });

  it("D6: notes and strokes are stored in image px and keep their screen size at fit 0.4", () => inTurn({
    "D6: a note's font is 16 screen px at fit 0.4, and its stored size is in image px": async () => {
      const { stage, onMarksChange } = editor();
      await measure();
      await flush();
      await act(() => { (document.querySelector("[data-tool=\"text\"]") as HTMLButtonElement).click(); });
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      const input = document.querySelector("[data-note-input]") as HTMLInputElement;
      await act(() => {
        input.value = "hi";
        input.dispatchEvent(new (win() as any).Event("input", { bubbles: true }));
      });
      await act(() => { input.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "Enter" })); });
      await flush();
      const sent = onMarksChange.mock.calls[0]![0] as unknown as { marks: { type: string; s: number }[] };
      // fit 0.4: the stored size is 1/0.4, so font 16 * s * 0.4 = 16 screen px
      expect(sent.marks[0]!.s).toBeCloseTo(2.5, 6);
      expect(16 * sent.marks[0]!.s * 0.4).toBeCloseTo(16, 6);
    },
    "D6: a stroke is stored in image px, so it draws 4 screen px at fit 0.4": async () => {
      await withMockCtx(async (ctx) => {
        const { stage, onMarksChange } = editor();
        await measure();
        await flush();
        await drag(stage, [{ x: 100, y: 100 }, { x: 140, y: 100 }]);
        await flush();
        const sent = onMarksChange.mock.calls[0]![0] as unknown as { marks: { w: number }[] };
        expect(sent.marks[0]!.w).toBeCloseTo(10, 6);
        const strokes = ctx.calls.filter((c) => c.op === "stroke").map((c) => c.args).slice(-2);
        expect(strokes[1]![1]).toBeCloseTo(4, 6);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("a swatch sets the colour of the next stroke", async () => {
    await withMockCtx(async (ctx) => {
      const { stage, container } = editor();
      await measure();
      await flush();
      await act(() => (container.querySelector('[data-swatch="2"]') as HTMLButtonElement).click());
      ctx.calls.length = 0;
      await drag(stage, [{ x: 100, y: 100 }, { x: 140, y: 100 }]);
      await flush();
      const strokes = ctx.calls.filter((c) => c.op === "stroke").map((c) => c.args);
      expect(strokes[1]![0]).toBe("#4dacb2");
    });
  });
});

// ---- 3c: Text notes ---------------------------------------------------------

const noteInput = () => document.querySelector("[data-note-input]") as HTMLInputElement | null;
const noteEls = (container: HTMLElement) => Array.from(container.querySelectorAll("[data-note]")) as HTMLElement[];
const markTexts = (onMarksChange: ReturnType<typeof mock>) =>
  (onMarksChange.mock.calls.at(-1)?.[0] as { marks: { type: string; t?: string; x?: number; y?: number }[] } | undefined)?.marks ?? [];

/** Type into the note input through the real input event (per the picker convention). */
async function typeNote(value: string) {
  const input = noteInput()!;
  await act(() => {
    input.value = value;
    input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
  });
}

const keyOn = (el: Element, key: string, init: KeyboardEventInit = {}) =>
  act(() => {
    el.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key, ...init }));
  });

const textTool = async (container: HTMLElement) =>
  act(() => {
    (container.querySelector('[data-tool="text"]') as HTMLButtonElement).click();
  });

/** A text setup: draw entry, the Text tool on, the stage measured. */
async function textSetup() {
  const r = editor();
  await measure();
  await flush();
  await textTool(r.container);
  return r;
}

/** A click: press and release (a new note opens on the release now, not the press). */
const clickStage = async (stage: HTMLElement, x: number, y: number, id = 1) => {
  await pointer(stage, "pointerdown", { id, x, y });
  await pointer(stage, "pointerup", { id, x, y });
};

describe("CaptureEditor notes (3c)", () => {
  it("Text + click creates a draft input; typing and Enter commits a counted note", async () => {
    await withMockCtx(async () => {
      const { stage, container, onMarksChange, ctx } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      const input = noteInput();
      expect(input).not.toBeNull();
      expect(input!.placeholder).toBe("Type a note");
      expect(input!.getAttribute("aria-label")).toBe("Note text");
      // not counted while it is being typed
      expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
      await typeNote("hello");
      await keyOn(input!, "Enter");
      await flush();
      expect(noteInput()).toBeNull();
      expect(container.querySelector("[data-editor-count]")!.textContent).toBe("1 mark");
      const marks = markTexts(onMarksChange);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toMatchObject({ type: "text", t: "hello" });
      // F8: the note is painted on the marks canvas, not a DOM copy.
      expect(noteEls(container)).toHaveLength(0);
      expect(painted(ctx, "fillText").flat()).toContain("hello");
      // the anchor is the click point in image px: fit 0.4, y offset 100
      expect(marks[0]!.x).toBeCloseTo(300, 6);
      expect(marks[0]!.y).toBeCloseTo(250, 6);
    });
  });

  it("Esc or an empty Enter leaves no note", () => inTurn({
    "Esc while typing removes the note and does not call onCancel": async () => {
      await withMockCtx(async () => {
        const { stage, container, onCancel, onMarksChange, ctx } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("nope");
        await keyOn(noteInput()!, "Escape");
        await flush();
        expect(noteInput()).toBeNull();
        expect(painted(ctx, "fillText")).toHaveLength(0);
        expect(onCancel).toHaveBeenCalledTimes(0);
        expect(onMarksChange).toHaveBeenCalledTimes(0);
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
      });
    },
    "an empty note is dropped on Enter": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange, ctx } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await keyOn(noteInput()!, "Enter");
        await flush();
        expect(noteInput()).toBeNull();
        expect(painted(ctx, "fillText")).toHaveLength(0);
        expect(onMarksChange).toHaveBeenCalledTimes(0);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("double-click on a committed note reopens it with its text; Enter replaces that note, not adds one", async () => {
    await withMockCtx(async () => {
      const { stage, onMarksChange } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("first");
      await keyOn(noteInput()!, "Enter");
      await flush();
      const dbl = new (win().MouseEvent)("dblclick", { bubbles: true, cancelable: true });
      Object.defineProperties(dbl, { clientX: { value: 130 }, clientY: { value: 200 } });
      await act(() => { stage.dispatchEvent(dbl); });
      await flush();
      expect(noteInput()!.value).toBe("first");
      await typeNote("second");
      await keyOn(noteInput()!, "Enter");
      await flush();
      expect(markTexts(onMarksChange).map((m) => m.t)).toEqual(["second"]);
    });
  });

  it("a selected note: Delete (pill or key) removes it, Undo brings it back", () => inTurn({
    "a selected note shows [Edit text] [Delete]; Delete removes it and Undo brings it back": async () => {
      await withMockCtx(async () => {
        const { stage, container, onMarksChange, ctx } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("gone soon");
        await keyOn(noteInput()!, "Enter");
        await flush();
        // a tap on the note selects it
        await clickStage(stage, 125, 200, 2);
        await flush();
        const bar = container.querySelector("[data-note-toolbar]") as HTMLElement;
        expect(bar).not.toBeNull();
        const del = container.querySelector("[data-note-delete]") as HTMLButtonElement;
        const editBtn = container.querySelector("[data-note-edit]") as HTMLButtonElement;
        expect(editBtn.textContent).toBe("Edit text");
        expect(del.textContent).toBe("Delete");
        await act(() => del.click());
        await flush();
        // The calls are a log: the last paint cleared the canvas and drew no note.
        expect(ctx.calls.slice(lastPaint(ctx.calls))).not.toContainEqual(expect.objectContaining({ op: "fillText" }));
        expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
        await act(() => (container.querySelector("[data-editor-undo]") as HTMLButtonElement).click());
        await flush();
        // Undo repainted the note (F8: the canvas, not a DOM copy).
        expect(painted(ctx, "fillText").flat()).toContain("gone soon");
        expect(markTexts(onMarksChange)).toHaveLength(1);
      });
    },
    "Delete on the keyboard removes the selected note": async () => {
      await withMockCtx(async () => {
        const { stage, ctx } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("key me");
        await keyOn(noteInput()!, "Enter");
        await flush();
        await clickStage(stage, 125, 200, 2);
        await flush();
        await keyOn(document.body, "Delete");
        await flush();
        // The last paint has no note on it (the calls before it still do).
        expect(ctx.calls.slice(lastPaint(ctx.calls))).not.toContainEqual(expect.objectContaining({ op: "fillText" }));
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Select mode: the pill's buttons work with a REAL press - the stage must not deselect first", () => inTurn({
    ...Object.fromEntries((["delete", "edit"] as const).map((which) => [
      `Select mode: the pill's ${which === "delete" ? "Delete" : "Edit text"} works with a REAL press (pointerdown, pointerup, click) - the stage must not deselect first`, async () => {
        await withMockCtx(async () => {
          const { stage, container, onMarksChange } = await textSetup();
          await clickStage(stage, 120, 200);
          await flush();
          await typeNote("pill target");
          await keyOn(noteInput()!, "Enter");
          await flush();
          // Select tool, then a press on the note selects it.
          await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "v" })); });
          await pointer(stage, "pointerdown", { id: 5, x: 125, y: 205 });
          await pointer(stage, "pointerup", { id: 5, x: 125, y: 205 });
          await flush();
          const btn = container.querySelector(`[data-note-${which}]`) as HTMLButtonElement;
          expect(btn).not.toBeNull();
          // The real sequence on the pill button, at a point with no mark under it.
          await pointer(btn, "pointerdown", { id: 6, x: 700, y: 20 });
          await pointer(btn, "pointerup", { id: 6, x: 700, y: 20 });
          await flush();
          // Still mounted: the stage did not deselect the note on the button's pointerdown.
          expect(btn.isConnected).toBe(true);
          await act(() => btn.click());
          await flush();
          if (which === "delete") {
            expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
            expect(markTexts(onMarksChange)).toHaveLength(0);
          } else {
            expect(noteInput()!.value).toBe("pill target");
          }
        });
      }
    ])),
  }, () => cleanIt({ withoutJsdom: true })));

  it("every editor button shows the pointer cursor - colour swatches and the note's Edit text / Delete included", async () => {
    await withMockCtx(async () => {
      const { stage, container } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("cursor check");
      await keyOn(noteInput()!, "Enter");
      await flush();
      await clickStage(stage, 125, 200, 2);
      await flush();
      expect(container.querySelector("[data-note-toolbar]")).not.toBeNull();
      const buttons = [...container.querySelectorAll("[data-capture-editor] button, [data-note-toolbar] button")] as HTMLButtonElement[];
      expect(buttons.filter((b) => b.hasAttribute("data-swatch")).length).toBeGreaterThan(0);
      const missing = buttons.filter((b) => !b.className.split(/\s+/).includes("cursor-pointer")).map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim());
      expect(missing).toEqual([]);
    });
  });

  it("a swatch click recolours the selected note; a tap on empty stage deselects", async () => {
    await withMockCtx(async () => {
      const { stage, container, onMarksChange } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("tint me");
      await keyOn(noteInput()!, "Enter");
      await flush();
      await clickStage(stage, 125, 200, 2);
      await flush();
      await act(() => (container.querySelector('[data-swatch="1"]') as HTMLButtonElement).click());
      await flush();
      const m = markTexts(onMarksChange)[0] as { c?: string };
      expect(m.c).toBe("#ffd43b");
      await clickStage(stage, 600, 500, 4);
      await flush();
      expect(container.querySelector("[data-note-toolbar]")).toBeNull();
    });
  });

});

// ---- 3d: the docked note bar (coarse pointer, M4) ---------------------------

/** Stub matchMedia (coarse) and visualViewport / innerHeight for one test. */
async function withTouch(
  opts: { vvHeight?: number; innerHeight?: number; offsetTop?: number; noVV?: boolean },
  run: () => Promise<void>,
) {
  const w = win();
  const savedMM = w.matchMedia;
  const savedVV = Object.getOwnPropertyDescriptor(w, "visualViewport");
  const savedIH = Object.getOwnPropertyDescriptor(w, "innerHeight");
  w.matchMedia = (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(w, "innerHeight", { configurable: true, value: opts.innerHeight ?? 667 });
  if (opts.noVV) delete w.visualViewport;
  else
    Object.defineProperty(w, "visualViewport", {
      configurable: true,
      value: { height: opts.vvHeight ?? 667, offsetTop: opts.offsetTop ?? 0, addEventListener() {}, removeEventListener() {} },
    });
  try {
    await run();
  } finally {
    w.matchMedia = savedMM;
    if (savedVV) Object.defineProperty(w, "visualViewport", savedVV);
    else delete w.visualViewport;
    if (savedIH) Object.defineProperty(w, "innerHeight", savedIH);
    else delete w.innerHeight;
  }
}

const bar = () => document.querySelector("[data-note-bar]") as HTMLElement | null;

/** Place a note with the Text tool on a coarse pointer. */
async function touchNote() {
  const r = await textSetup();
  await clickStage(r.stage, 120, 200);
  await flush();
  return r;
}

describe("CaptureEditor note box: create, move, resize (slice 3)", () => {
  /** The draft textarea's style, in display px. */
  const inputStyle = () => (document.querySelector("[data-note-input]") as HTMLElement).style;

  it("1: a Text drag makes the dragged box, a tap the default one", () => inTurn({
    "1: a Text-tool drag stores the dragged region in image px and opens typing": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        // fit 0.4: a 300x100 CSS drag is 750x250 image px.
        await drag(stage, [{ x: 100, y: 140 }, { x: 250, y: 190 }, { x: 400, y: 240 }]);
        await flush();
        expect(noteInput()).not.toBeNull();
        expect(parseFloat(inputStyle().width)).toBeCloseTo(300, 6);
        expect(parseFloat(inputStyle().height)).toBeCloseTo(100, 6);
        // round-trip through the stored mark: image px, 750x250 (plus the min height)
        await typeNote("x");
        await keyOn(noteInput()!, "Enter");
        await flush();
        const m = markTexts(onMarksChange)[0] as unknown as { x: number; y: number; w: number; h: number };
        expect(m.w).toBeCloseTo(750, 0);
        expect(m.h).toBeGreaterThanOrEqual(250);
      });
    },
    "1: a tap keeps the default box: 200 screen px wide, one line tall": async () => {
      await withMockCtx(async () => {
        const { stage } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 120, y: 200 });
        await pointer(stage, "pointerup", { id: 1, x: 120, y: 200 });
        await flush();
        expect(noteInput()).not.toBeNull();
        expect(parseFloat(inputStyle().width)).toBeCloseTo(200, 6);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("3: a handle drag resizes its own edges, down to the minimum and never clipping the text", () => inTurn({
    "3: a handle drag resizes only its own edges, and never flips past the minimum": async () => {
      await withMockCtx(async () => {
        const { stage, container } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        await flush();
        const before = { left: parseFloat(inputStyle().left), top: parseFloat(inputStyle().top), width: parseFloat(inputStyle().width), height: parseFloat(inputStyle().height) };
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        expect(se).toBeTruthy();
        await pointer(se, "pointerdown", { id: 2, x: 120, y: 150 });
        await pointer(stage, "pointermove", { id: 2, x: 180, y: 200 });
        await pointer(stage, "pointerup", { id: 2, x: 180, y: 200 });
        await flush();
        // se: the top-left is untouched, the box grows by the drag.
        expect(parseFloat(inputStyle().left)).toBeCloseTo(before.left, 6);
        expect(parseFloat(inputStyle().top)).toBeCloseTo(before.top, 6);
        expect(parseFloat(inputStyle().width)).toBeCloseTo(before.width + 60, 6);
        // Dragged far past the opposite corner: it stops at the minimum, no flip.
        await pointer(container.querySelector('[data-region-handle="se"]') as HTMLElement, "pointerdown", { id: 3, x: 120 + before.width + 60, y: 200 });
        await pointer(stage, "pointermove", { id: 3, x: -500, y: -500 });
        await pointer(stage, "pointerup", { id: 3, x: -500, y: -500 });
        await flush();
        expect(parseFloat(inputStyle().width)).toBeGreaterThan(0);
        expect(parseFloat(inputStyle().height)).toBeGreaterThan(0);
      });
    },
    "3b: a narrower resize grows the committed box to fit its text (D18: never clips)": async () => {
      await withMockCtx(async () => {
        const { stage, container, onMarksChange } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        await typeNote("a long note that wraps over several lines when the box is narrow");
        await keyOn(noteInput()!, "Enter");
        await flush();
        const before = markTexts(onMarksChange)[0] as unknown as { w: number; h: number };
        // Drag the east handle far left: the box gets narrow.
        const e = container.querySelector('[data-region-handle="e"]') as HTMLElement;
        expect(e).toBeTruthy();
        // jsdom has no layout, so the press uses plain coordinates (as test 3 does).
        await pointer(e, "pointerdown", { id: 2, x: 120, y: 150 });
        await pointer(stage, "pointermove", { id: 2, x: -200, y: 150 });
        await pointer(stage, "pointerup", { id: 2, x: -200, y: 150 });
        await flush();
        const after = markTexts(onMarksChange)[0] as unknown as { w: number; h: number };
        expect(after.w).toBeLessThan(before.w);
        // The height grew rather than the text being clipped.
        expect(after.h).toBeGreaterThan(before.h);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor note frame (#4: RegionSelection's look, D21)", () => {
  it("the selected note is framed by RegionSelection: 3px accent outline and round handles", async () => {
    await withMockCtx(async () => {
      const { stage, container } = await textSetup();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      await typeNote("framed");
      await keyOn(noteInput()!, "Enter");
      await flush();
      // The shared organism renders the frame, not a custom outline.
      const frame = container.querySelector("[data-desktop-selection]") as HTMLElement;
      expect(frame).not.toBeNull();
      expect(classes(frame).has("border-[3px]")).toBe(true);
      // Round handles, and they are the shared ones: the DOT is the round part
      // (F15 - the hit span is invisible, so it draws nothing).
      const handles = Array.from(container.querySelectorAll("[data-region-handle]")) as HTMLElement[];
      expect(handles.length).toBeGreaterThan(0);
      for (const h of handles) {
        const dot = h.querySelector("[data-region-handle-dot]") as HTMLElement;
        expect(dot).not.toBeNull();
        expect(classes(dot).has("rounded-full")).toBe(true);
        expect(classes(dot).has("bg-[#0b6560]")).toBe(true);
      }
    });
  });
});

describe("CaptureEditor Undo (#3: disabled only with an empty history)", () => {
  it("Undo is enabled with marks and disabled again once the history is emptied", () => inTurn({
    ...Object.fromEntries([true, false].map((wide) => [
      `with marks Undo is enabled, and disabled again once the history is emptied (${wide ? "desktop" : "phone"})`, async () => {
        await withWidth(wide, async () => {
          const { stage, container } = setup();
          await measure();
          await flush();
          const undo = () => container.querySelector("[data-editor-undo]") as HTMLButtonElement;
          expect(undo().disabled).toBe(true);
          // Commit a note: the count shows it, and Undo can take it back.
          await act(() => (container.querySelector("[data-tool=text]") as HTMLButtonElement).click());
          await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
          await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
          await flush();
          await typeNote("undo me");
          await keyOn(noteInput()!, "Enter");
          await flush();
          expect(container.querySelector("[data-editor-count]")!.textContent).toContain("1");
          expect(undo().disabled).toBe(false);
          await act(() => undo().click());
          await flush();
          expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
          expect(undo().disabled).toBe(true);
        });
      }
    ])),
  }, () => cleanIt({ withoutJsdom: true })));
});

describe("CaptureEditor tools (five, with keys)", () => {
  it("offers all five tools with an 18px icon, a title that names the key, and Draw as the default", async () => {
    const { container } = setup();
    await measure();
    await flush();
    const ids = () => Array.from(container.querySelectorAll("[data-tool]")).map((b) => b.getAttribute("data-tool"));
    expect(ids()).toEqual(["select", "draw", "rect", "ellipse", "text"]);
    for (const b of Array.from(container.querySelectorAll("[data-tool]")) as HTMLElement[]) {
      expect(b.getAttribute("aria-label")).toBeTruthy();
      expect(b.getAttribute("title")).toMatch(/\([VDROT]\)$/);
      const svg = b.querySelector("svg")!;
      expect([svg.getAttribute("width"), svg.getAttribute("height")]).toEqual(["18", "18"]);
      expect(svg.getAttribute("stroke")).toBe("currentColor");
    }
    expect(container.querySelector('[data-tool="draw"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  it("the bare keys pick a tool, and they are off while typing a note", async () => {
    const { container, stage } = setup();
    await measure();
    await flush();
    const key = async (k: string) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: k })); });
    for (const [k, id] of [["r", "rect"], ["o", "ellipse"], ["v", "select"], ["t", "text"], ["d", "draw"]] as const) {
      await key(k);
      await flush();
      expect(container.querySelector(`[data-tool="${id}"]`)!.getAttribute("aria-pressed")).toBe("true");
    }
    // Open a note, type into it: "r" is text now, not the Rectangle tool.
    await key("t");
    await pointer(stage, "pointerdown", { id: 1, x: 100, y: 200 });
    await pointer(stage, "pointerup", { id: 1, x: 100, y: 200 });
    await flush();
    const input = document.querySelector("[data-note-input]") as HTMLInputElement;
    expect(input).not.toBeNull();
    input.focus();
    await act(() => { input.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "r" })); });
    await flush();
    expect(container.querySelector('[data-tool="text"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  it("a rectangle drag commits ONE shape mark (one undo entry); a click without a drag makes nothing", async () => {
    await withMockCtx(async () => {
      const { stage, onMarksChange, container } = editor();
      await measure();
      await flush();
      const key = async (k: string) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: k })); });
      await key("r");
      await drag(stage, [{ x: 100, y: 140 }, { x: 160, y: 200 }]);
      await flush();
      const last = onMarksChange.mock.calls.at(-1)![0].marks;
      expect(last).toHaveLength(1);
      const shape = last[0]! as { type: string; w: number; h: number };
      expect(shape.type).toBe("rect");
      expect(shape.w).toBeGreaterThan(0);
      expect(shape.h).toBeGreaterThan(0);
      // Undo takes the whole shape back in one step.
      await act(() => { (container.querySelector("[data-editor-undo]") as HTMLButtonElement).click(); });
      await flush();
      expect(onMarksChange.mock.calls.at(-1)![0].marks).toHaveLength(0);
      // A click (no move) makes nothing.
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      await flush();
      expect(onMarksChange.mock.calls.at(-1)![0].marks).toHaveLength(0);
    });
  });
});

describe("CaptureEditor Select (3d)", () => {
  const pen = { type: "pen" as const, c: "#f00", w: 4, pts: [{ x: 100, y: 100 }, { x: 160, y: 100 }] };
  const shape = { type: "rect" as const, c: "#0f0", sw: 4, x: 100, y: 200, w: 60, h: 40 };
  /** The editor with two marks: fit is 620 / 2000 = 0.31, so 1 client px = 2000/620 image px. */
  const withMarks = async () => {
    const onMarksChange = mock((_n: EditMarks) => {});
    const r = render(<CaptureEditor original={capture()} marks={{ marks: [pen, shape] }} onCancel={() => {}} onDone={() => {}} onMarksChange={onMarksChange} />);
    const stage = sizeStage(r.container, 620, 600);
    await measure();
    await flush();
    const key = async (k: string) => act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: k })); });
    await key("v");
    await flush();
    return { ...r, stage, onMarksChange, key };
  };

  it("Select picks and frames any mark; the frame is the only outline", () => inTurn({
    "Select picks any mark (a stroke too) and frames it": async () => {
      const { container, stage } = await withMarks();
      // The stroke is at image y=100: 0.31 * 100 + the centring offset (600-310)/2 = 145.
      await pointer(stage, "pointerdown", { id: 1, x: 52, y: 180 });
      await pointer(stage, "pointerup", { id: 1, x: 52, y: 180 });
      await flush();
      // The frame is drawn for the selected mark (the handles of the region).
      expect(container.querySelector("[data-region-handle]")).not.toBeNull();
    },
    "F4: a selected note has no dashed outline of its own - the frame is the only one": async () => {
      await withMockCtx(async () => {
        const { stage, container } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("x");
        await keyOn(noteInput()!, "Enter");
        await flush();
        // Select the note (a press on its body).
        await pointer(stage, "pointerdown", { id: 2, x: 120, y: 200 });
        await pointer(stage, "pointerup", { id: 2, x: 120, y: 200 });
        await flush();
        expect(container.querySelectorAll("[data-region-handle]").length).toBeGreaterThan(0);
        const note = Array.from(container.querySelectorAll("div")).find((d) => (d as HTMLElement).style.outline?.includes("dashed"));
        expect(note).toBeUndefined();
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("dragging a selected mark moves it as ONE undo entry", async () => {
    const { stage, onMarksChange } = await withMarks();
    // Past MIN_DRAG_PX (4), or the press is still a click.
    await pointer(stage, "pointerdown", { id: 1, x: 52, y: 180 });
    await pointer(stage, "pointermove", { id: 1, x: 92, y: 180 });
    await pointer(stage, "pointerup", { id: 1, x: 92, y: 180 });
    await flush();
    const marks = onMarksChange.mock.calls.at(-1)![0].marks;
    expect(marks).toHaveLength(2);
    const moved = marks[0] as { type: string; pts: { x: number; y: number }[] };
    expect(moved.type).toBe("pen");
    // 40 client px at fit 0.31: 40 * 2000/620 = 129 image px.
    expect(moved.pts[0]!.x).toBeCloseTo(100 + (40 * 2000) / 620, 0);
    expect(moved.pts[0]!.y).toBe(100);
  });

  it("a note wraps in image px: the same lines and height at every scale", () => inTurn({
    "F8: the painted line count is the same at scale 0.34, 1 and 2 - the wrap is in image px": async () => {
      // The bug: paintNote was handed the STAGE scale, so it set a bigger font and
      // re-wrapped at the screen's size - the breaks differed from the model's and
      // the PNG's, and a note spilled out of its own box. The note is wrapped in
      // image px at its own s, so every scale must paint wrapLines' lines.
      const note = { type: "text" as const, t: "the quick brown fox jumps over the lazy dog again and again", c: "#f00", s: 2, x: 0, y: 0, w: 300, h: 40 };
      const expected = wrapLines(note.t, note.w - 2 * 8 * note.s, note.s, (text: string, s: number) => text.length * 16 * s * 0.5).length;
      expect(expected).toBeGreaterThan(2);
      const painted = async (px: number) => {
        let lines = 0;
        await withMockCtx(async (ctx) => {
          const r = render(<CaptureEditor original={capture()} marks={{ marks: [note] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
          // 2000 image px wide: the stage width sets the fit, so px / 2000 is scale.
          sizeStage(r.container, Math.round(2000 * px), 600);
          await measure();
          await flush();
          const texts = ctx.calls.slice(lastPaint(ctx.calls)).filter((c) => c.op === "fillText");
          lines = texts.length;
          // ...and the font is the note's own image-px one, whatever the scale.
          for (const c of texts) expect(c.args[3]).toBe(`600 ${16 * note.s}px ${NOTE_FAMILY}`);
          r.unmount();
        });
        return lines;
      };
      expect(await painted(0.34)).toBe(expected);
      expect(await painted(1)).toBe(expected);
      expect(await painted(2)).toBe(expected);
      // The export (2000x1000, exportScale 1) wraps at image px too.
      await withSave({}, async () => {
        // A fresh editor with the note: editor() renders no marks.
        const { container } = render(<CaptureEditor original={capture()} marks={{ marks: [note] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
        await measure();
        await flush();
        await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
        await settle();
        // Only the export's paint: the editor drew on the same recording context.
        const calls = (win().HTMLCanvasElement.prototype.getContext("2d") as ReturnType<typeof mockCtx>).calls;
        const exports = calls.slice(lastPaint(calls)).filter((c) => c.op === "fillText").map((c) => c.args);
        expect(exports.length).toBe(expected);
        for (const a of exports) expect(a[3]).toBe(`600 ${16 * note.s}px ${NOTE_FAMILY}`);
      });
    },
    "F1: long text at a narrow box wraps and its height grows, at fit AND at 2x zoom": async () => {
      // A note 200 image px wide with text far longer than one line, drawn at two
      // scales: the wrap is measured in image px at the note's s, so the line
      // count (and so the height) is the SAME at both - the stage scale must not
      // widen the limit (the bug: at fit the limit was ~3x too wide and clipped).
      const long = { type: "text" as const, t: "the quick brown fox jumps over the lazy dog again and again", c: "#f00", s: 3, x: 10, y: 10, w: 200, h: 20 };
      const lines = async () => {
        let seen = { atFit: 0, zoomed: 0 };
        await withMockCtx(async (ctx) => {
          const r = render(<CaptureEditor original={capture()} marks={{ marks: [long] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
          sizeStage(r.container, 620, 600);
          await measure();
          await flush();
          // F8: the lines are what the canvas is asked to draw (one fillText each).
          const since = (from: number) => ctx.calls.slice(from).filter((c) => c.op === "fillText").length;
          const atFit = since(lastPaint(ctx.calls));
          const zoomIn = r.container.querySelector("[data-editor-zoom-in]") as HTMLButtonElement;
          // Fit is 0.31; a few steps of zoom take it past 1 (the exact factor does
          // not matter - only that the scale changed a lot).
          for (let i = 0; i < 6; i++) await act(() => { zoomIn.click(); });
          await flush();
          const zoomed = since(lastPaint(ctx.calls));
          r.unmount();
          seen = { atFit, zoomed };
        });
        return seen;
      };
      const { atFit, zoomed } = await lines();
      expect(atFit).toBeGreaterThan(1);
      expect(zoomed).toBe(atFit);
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("F5/F6/F7: the zoom readout never wraps, the status line is a row with a surface, and phone shows the count once", async () => {
    const { container } = editor();
    await flush();
    // F5: one no-wrap token with a floor, so the readout cannot jump.
    const zoom = container.querySelector("[data-editor-zoom]") as HTMLElement;
    expect(zoom.className).toContain("whitespace-nowrap");
    expect(zoom.className).toContain("tabular-nums");
    // F6: the status line is a static row (not an overlay) on the surface.
    const status = container.querySelector("[data-editor-status]") as HTMLElement;
    expect(status.className).not.toContain("absolute");
    expect(status.className).toContain("bg-surface");
    await withTouch({}, async () => {
      const r = render(<CaptureEditor original={capture()} marks={{ marks: [] }} onCancel={() => {}} onDone={() => {}} onMarksChange={() => {}} />);
      sizeStage(r.container, 800, 600);
      await flush();
      // F7: on phone the count lives in the top bar only - one element.
      expect(r.container.querySelectorAll("[data-editor-count]").length).toBe(1);
      r.unmount();
    });
  });

  it("Delete removes the selected mark, and a press on empty space clears the selection", async () => {
    const { stage, onMarksChange, key } = await withMarks();
    await pointer(stage, "pointerdown", { id: 1, x: 52, y: 180 });
    await pointer(stage, "pointerup", { id: 1, x: 52, y: 180 });
    await flush();
    await key("Delete");
    await flush();
    expect(onMarksChange.mock.calls.at(-1)![0].marks.map((m) => m.type)).toEqual(["rect"]);
  });
});

describe("CaptureEditor toolbar (one action row, a pressed tool)", () => {
  it("one pressed tool, and one action row on the desktop", () => inTurn({
    "exactly one tool is pressed, matching the current tool, and it has a pressed style": async () => {
      const { container } = setup();
      await measure();
      await flush();
      const tools = () => Array.from(container.querySelectorAll("[data-tool]")) as HTMLElement[];
      const pressed = () => tools().filter((t) => t.getAttribute("aria-pressed") === "true").map((t) => t.getAttribute("data-tool"));
      expect(pressed()).toEqual(["draw"]);
      await act(() => (container.querySelector("[data-tool=text]") as HTMLButtonElement).click());
      await flush();
      expect(pressed()).toEqual(["text"]);
      // Every tool's pressed look comes from the class, not only from hover.
      for (const t of tools()) {
        expect(classes(t).has("aria-pressed:bg-teal-soft")).toBe(true);
        expect(classes(t).has("aria-pressed:text-accent-collaboration")).toBe(true);
      }
    },
    "desktop has ONE action row: one each of done, cancel, fit and zoom, and the hint in the status line": async () => {
      const { container } = setup();
      await measure();
      await flush();
      for (const hook of ["data-editor-done", "data-editor-cancel", "data-editor-fit", "data-editor-zoom"]) {
        expect(container.querySelectorAll(`[${hook}]`)).toHaveLength(1);
      }
      const status = container.querySelector("[data-editor-status]") as HTMLElement;
      expect(status.querySelector("[data-editor-hint]")).not.toBeNull();
      expect(status.querySelector("[data-editor-count]")).not.toBeNull();
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor note pill at the edge (#2)", () => {
  it("at 200% zoom, a note at the right edge keeps the pill inside the visible stage", async () => {
    await withMockCtx(async () => {
      const { stage, container } = await textSetup();
      // A note near the image's right edge.
      await pointer(stage, "pointerdown", { id: 1, x: 400, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 400, y: 140 });
      await typeNote("edge note");
      await keyOn(noteInput()!, "Enter");
      await flush();
      // Zoom to 200%.
      for (let i = 0; i < 40; i++) await wheelOn(stage, { deltaY: -100, ctrlKey: true });
      await flush();
      expect(zoomText(container)).toBe("800%");
      const pill = container.querySelector("[data-note-toolbar]") as HTMLElement | null;
      expect(pill).not.toBeNull();
      const left = parseFloat(pill!.style.left);
      // The stage is 800 wide in setup; the pill never leaves it (8px margin).
      expect(left).toBeLessThanOrEqual(800 - 8);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(parseFloat(pill!.style.top)).toBeGreaterThanOrEqual(8);
    });
  });
});

describe("CaptureEditor note box: move, typing, touch, keys (slice 3)", () => {
  const inputStyle = () => (document.querySelector("[data-note-input]") as HTMLElement).style;
  const commitNote = async (text: string) => {
    await typeNote(text);
    await keyOn(noteInput()!, "Enter");
    await flush();
  };

  it("2: a body drag moves the box with the draft, one history entry, and Undo restores the start", async () => {
    await withMockCtx(async () => {
      const { stage, container, onMarksChange } = await textSetup();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      await commitNote("n");
      const start = markTexts(onMarksChange)[0] as unknown as { x: number; y: number };
      // Press the note's body and drag it.
      await pointer(stage, "pointerdown", { id: 2, x: 110, y: 150 });
      await pointer(stage, "pointermove", { id: 2, x: 160, y: 190 });
      // The draft moved: the frame that wraps the dragged note follows it
      // (F8: the note itself is on the canvas, so the frame is the live DOM box).
      const during = container.querySelector("[data-desktop-selection]") as HTMLElement | null;
      expect(during).not.toBeNull();
      const left = parseFloat(during!.style.left);
      expect(left).toBeGreaterThan(100);
      await pointer(stage, "pointerup", { id: 2, x: 160, y: 190 });
      await flush();
      const moved = markTexts(onMarksChange)[0] as unknown as { x: number; y: number };
      expect(moved.x).toBeCloseTo(start.x + 125, 6); // 50 client px / fit 0.4
      expect(onMarksChange.mock.calls.length).toBe(2); // the create, then the one move
      await act(() => { (container.querySelector("[data-editor-undo]") as HTMLButtonElement).click(); });
      const back = markTexts(onMarksChange)[0] as unknown as { x: number; y: number };
      expect(back).toEqual(start);
    });
  });

  it("4: typing wraps in the box and the box grows with the text (D18)", async () => {
    await withMockCtx(async () => {
      const { stage } = await textSetup();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      const one = parseFloat(inputStyle().height);
      await typeNote("a long note that certainly needs more than one line of the box");
      await flush();
      expect(parseFloat(inputStyle().height)).toBeGreaterThan(one);
    });
  });

  it("4: Enter keeps the edit, Esc the old text; a new empty note goes", () => inTurn({
    "4: Esc drops a new empty note, and keeps the old text of an existing one": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        await keyOn(noteInput()!, "Escape");
        await flush();
        expect(noteInput()).toBeNull();
        expect(onMarksChange).not.toHaveBeenCalled();
        await pointer(stage, "pointerdown", { id: 2, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 2, x: 100, y: 140 });
        await commitNote("keep me");
        // Reopen it, change the text, then Esc: the committed note is unchanged.
        // The note is on the canvas now, so the double-click goes to the stage at
        // its client point (F8).
        const dbl = new (win().MouseEvent)("dblclick", { bubbles: true, cancelable: true });
        Object.defineProperties(dbl, { clientX: { value: 110 }, clientY: { value: 150 } });
        await act(() => { stage.dispatchEvent(dbl); });
        await flush();
        expect(noteInput()!.value).toBe("keep me");
        await typeNote("changed");
        await keyOn(noteInput()!, "Escape");
        await flush();
        expect((markTexts(onMarksChange)[0] as unknown as { t: string }).t).toBe("keep me");
      });
    },
    "4b: Enter finishes the edit (the same as Done), a Shift+Enter newline is kept": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        await typeNote("first");
        // Shift+Enter is a newline in the note, not a finish.
        await keyOn(noteInput()!, "Enter", { shiftKey: true });
        await flush();
        expect(noteInput()).not.toBeNull();
        // typeNote replaces the value: type the whole text, as the caret would leave it.
        await typeNote("first\nsecond");
        await keyOn(noteInput()!, "Enter");
        await flush();
        // Enter finished the edit: the input is gone and the note is committed.
        expect(noteInput()).toBeNull();
        expect((markTexts(onMarksChange)[0] as unknown as { t: string }).t).toBe("first\nsecond");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  // F16: on touch the hint must say what a finger can do - no click, no
  // double-click, no Enter or Shift.
  it("F16: the hint is the touch wording when the pointer is coarse, the desktop one otherwise", async () => {
    const hint = (container: HTMLElement) => (container.querySelector("[data-editor-hint]") as HTMLElement | null)?.textContent ?? "";
    await withTouch({}, async () => {
      const { container } = editor();
      await flush();
      await act(() => { (container.querySelector('[aria-label="Text"]') as HTMLButtonElement).click(); });
      expect(hint(container)).toBe("Tap to place a note. Tap a note to select it, tap again to edit.");
      expect(hint(container)).not.toContain("Click");
    });
    const { container } = editor();
    await flush();
    await act(() => { (container.querySelector('[aria-label="Text"]') as HTMLButtonElement).click(); });
    expect(hint(container)).toBe("Click to place a note. Enter to finish, drag to move, double-click to change it.");
  });

  it("5: touch has 4 corner handles at 44px, none while typing, and commits on Done", async () => {
    await withTouch({}, async () => {
      await withMockCtx(async () => {
        const { stage, container } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        // Typing: no handles at all on touch.
        expect(container.querySelectorAll("[data-region-handle]").length).toBe(0);
        await typeNote("t");
        // The touch path types in the bar; its check commits.
        await act(() => { (document.querySelector("[data-note-bar-done]") as HTMLButtonElement).click(); });
        await flush();
        const handles = Array.from(container.querySelectorAll("[data-region-handle]"));
        expect(handles.map((h) => h.getAttribute("data-region-handle"))).toEqual(["nw", "ne", "se", "sw"]);
        for (const h of handles) {
          expect((h as HTMLElement).style.width).toBe("44px");
          // F15: the 44px is the invisible hit area; what is drawn is a 16px dot.
          const dot = h.querySelector("[data-region-handle-dot]") as HTMLElement;
          expect(dot).not.toBeNull();
          expect(dot.style.width).toBe("16px");
        }
      });
    });
  });

  it("6: arrows move the box 10 screen px, Shift+arrows resize it, Esc cancels without closing", async () => {
    await withMockCtx(async () => {
      const { stage, onCancel } = await textSetup();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
      const at = () => ({ left: parseFloat(inputStyle().left), width: parseFloat(inputStyle().width) });
      const before = at();
      await keyOn(stage, "ArrowRight");
      expect(at().left).toBeCloseTo(before.left + 10, 6);
      await keyOn(stage, "ArrowLeft");
      expect(at().left).toBeCloseTo(before.left, 6);
      const e = new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "ArrowRight", shiftKey: true });
      await act(() => { stage.dispatchEvent(e); });
      expect(at().width).toBeCloseTo(before.width + 10, 6);
      await keyOn(stage, "Escape");
      await flush();
      expect(onCancel).not.toHaveBeenCalled();
    });
  });
});

describe("CaptureEditor note input: keys and presses stay with the caret (bug report)", () => {
  it("keys and presses in the note input stay with it", () => inTurn({
    "Space and the arrows typed in the note input are not swallowed (not defaultPrevented)": async () => {
      await withMockCtx(async () => {
        const { stage } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        const input = noteInput()!;
        for (const key of [" ", "ArrowLeft", "ArrowRight"]) {
          const e = new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key });
          await act(() => { input.dispatchEvent(e); });
          expect({ key, prevented: e.defaultPrevented }).toEqual({ key, prevented: false });
        }
      });
    },
    "a press inside the note input keeps the note open and its text": async () => {
      await withMockCtx(async () => {
        const { stage } = await textSetup();
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 140 });
        await typeNote("half typed");
        const input = noteInput()!;
        await act(() => { input.dispatchEvent(new (win() as any).PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 3, clientX: 110, clientY: 150 })); });
        await flush();
        expect(noteInput()).not.toBeNull();
        expect(noteInput()!.value).toBe("half typed");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor selected note: handles and focus", () => {
  /** Commit one note at the click point, then select it with a press on its body. */
  async function oneNote(container: HTMLElement, stage: HTMLElement, p = { x: 120, y: 200 }) {
    await clickStage(stage, p.x, p.y);
    await flush();
    await typeNote("hello");
    await keyOn(noteInput()!, "Enter");
    await flush();
    await clickStage(stage, p.x + 4, p.y + 4);
    await flush();
    return container.querySelector("[data-note-toolbar]") as HTMLElement | null;
  }

  it("a handle press, dot included, resizes the note: one entry, no new note, no input", () => inTurn({
    "a handle on a SELECTED (not typing) note starts a resize, not a new note": async () => {
      await withMockCtx(async () => {
        const { container, stage, ctx } = await textSetup();
        expect(await oneNote(container, stage)).not.toBeNull();
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        expect(se).not.toBeNull();
        await pointer(se, "pointerdown", { id: 7, x: 160, y: 220 });
        await flush();
        // The handle resized the note: no new note, no input - the note stays
        // committed and drawn (F8: on the canvas, one copy).
        expect(noteInput()).toBeNull();
        expect(painted(ctx, "fillText").length).toBeGreaterThan(0);
      });
    },
    "F15a: a press on the handle's DOT (not the hit span) starts a resize": async () => {
      await withMockCtx(async () => {
        const { container, stage } = await textSetup();
        await oneNote(container, stage);
        const dot = container.querySelector('[data-region-handle="se"] [data-region-handle-dot]') as HTMLElement;
        expect(dot).not.toBeNull();
        const boxEl = dot.closest("[data-region-handle]")!.parentElement as HTMLElement;
        const w0 = parseFloat(boxEl.style.width);
        await pointer(dot, "pointerdown", { id: 11, x: 160, y: 220 });
        for (let i = 1; i <= 4; i++) await pointer(stage, "pointermove", { id: 11, x: 160 + i * 10, y: 220 });
        await pointer(stage, "pointerup", { id: 11, x: 200, y: 220 });
        await flush();
        // It resized the same note by the pointer distance (40 client px), it did
        // not deselect it or start a new one.
        expect(parseFloat(boxEl.style.width) - w0).toBeCloseTo(40, 0);
        expect(container.querySelectorAll("[data-desktop-selection]").length).toBe(1);
        expect(noteInput()).toBeNull();
      });
    },
    "a handle drag on a committed note resizes it (one entry) and does not open the input": async () => {
      await withMockCtx(async () => {
        const { container, stage, onMarksChange } = await textSetup();
        await oneNote(container, stage);
        const before = markTexts(onMarksChange)[0] as unknown as { x: number; y: number; w: number; h: number };
        const calls = onMarksChange.mock.calls.length;
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        await pointer(se, "pointerdown", { id: 7, x: 160, y: 220 });
        await pointer(stage, "pointermove", { id: 7, x: 200, y: 260 });
        await pointer(stage, "pointerup", { id: 7, x: 200, y: 260 });
        await flush();
        expect(noteInput()).toBeNull();
        expect(onMarksChange.mock.calls.length).toBe(calls + 1);
        const after = markTexts(onMarksChange)[0] as unknown as { x: number; y: number; w: number; h: number };
        // 40 client px = 100 image px at fit 0.4.
        expect(after.w - before.w).toBeCloseTo(100, 0);
        expect(after.h - before.h).toBeCloseTo(100, 0);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  // F15a: the visible dot sits at the CENTRE of the hit area, so a real press on
  // a handle lands on the dot - the resize must still start from there.

  it("several small moves add up to the pointer's distance, at any zoom", () => inTurn({
    "several small moves grow the width by their total, not by each move's whole delta": async () => {
      await withMockCtx(async () => {
        const { container, stage } = await textSetup();
        await oneNote(container, stage);
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        // fit 0.4 at zoom 1: 20 client px = 50 image px per move.
        const w0 = parseFloat((container.querySelector("[data-region-handle]")!.parentElement as HTMLElement).style.width);
        let x = 160;
        await pointer(se, "pointerdown", { id: 7, x, y: 220 });
        for (let i = 0; i < 6; i++) {
          x += 20;
          await pointer(stage, "pointermove", { id: 7, x, y: 220 });
        }
        await pointer(stage, "pointerup", { id: 7, x, y: 220 });
        await flush();
        const w1 = parseFloat((container.querySelector("[data-region-handle]")!.parentElement as HTMLElement).style.width);
        // 120 client px total = 300 image px = 120 screen px.
        expect(w1 - w0).toBeCloseTo(120, 0);
      });
    },
    "at 200% zoom several small moves still grow the width by their total": async () => {
      await withMockCtx(async () => {
        const { container, stage } = await textSetup();
        await oneNote(container, stage);
        // Zoom in to 200%: one client px is half an image px.
        for (let i = 0; i < 40; i++) await wheelOn(stage, { deltaY: -100, ctrlKey: true });
        const zoom = parseInt(container.querySelector("[data-editor-zoom]")!.textContent!);
        expect(zoom).toBeGreaterThan(100);
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        const boxEl = () => se.parentElement as HTMLElement;
        const w0 = parseFloat(boxEl().style.width);
        let x = 160;
        await pointer(se, "pointerdown", { id: 8, x, y: 220 });
        for (let i = 0; i < 5; i++) {
          x += 10;
          await pointer(stage, "pointermove", { id: 8, x, y: 220 });
        }
        await pointer(stage, "pointerup", { id: 8, x, y: 220 });
        await flush();
        // 50 client px at the zoom's scale, once - not compounded per move
        // (which would be ~5x). The 1.2 is the note's minimum width clamping.
        const w1 = parseFloat(boxEl().style.width);
        expect(w1 - w0).toBeGreaterThan(48);
        expect(w1 - w0).toBeLessThan(60);
      });
    },
    "several moves on a handle and on the body change the box by exactly the pointer distance / scale": async () => {
      await withMockCtx(async () => {
        const { container, stage } = await textSetup();
        await oneNote(container, stage);
        const box = () => {
          const el = container.querySelector("[data-region-handle]")!.parentElement as HTMLElement;
          return { x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) };
        };
        const b0 = box();
        // A handle: 8 moves of 10 client px right = 80 client px total = 200 image px.
        const se = container.querySelector('[data-region-handle="se"]') as HTMLElement;
        await pointer(se, "pointerdown", { id: 9, x: 160, y: 220 });
        for (let i = 1; i <= 8; i++) await pointer(stage, "pointermove", { id: 9, x: 160 + i * 10, y: 220 });
        await pointer(stage, "pointerup", { id: 9, x: 240, y: 220 });
        await flush();
        const b1 = box();
        expect(b1.w - b0.w).toBeCloseTo(80, 0);
        // The body: 5 moves of 10 client px right = 50 client px = 125 image px.
        await pointer(stage, "pointerdown", { id: 10, x: 170, y: 230 });
        for (let i = 1; i <= 5; i++) await pointer(stage, "pointermove", { id: 10, x: 170 + i * 10, y: 230 });
        await pointer(stage, "pointerup", { id: 10, x: 220, y: 230 });
        await flush();
        const b2 = box();
        expect(b2.x - b1.x).toBeCloseTo(50, 0);
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor new note by drag: the frame follows the drag", () => {
  it("a drag shows the live frame and opens typing only on release, at the dragged box", async () => {
    await withMockCtx(async () => {
      const { stage, container } = await textSetup();
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 140 });
      await pointer(stage, "pointermove", { id: 1, x: 300, y: 260 });
      await flush();
      // Mid-drag: the frame is the dragged box and no input is open yet.
      expect(noteInput()).toBeNull();
      const frame = container.querySelector("[data-region-handle]")?.parentElement as HTMLElement | null;
      expect(frame).not.toBeNull();
      const w = parseFloat(frame!.style.width);
      // 200 client px / fit 0.4 = 500 image px wide.
      expect(w).toBeCloseTo(500 * 0.4, 0);
      await pointer(stage, "pointerup", { id: 1, x: 300, y: 260 });
      await flush();
      expect(noteInput()).not.toBeNull();
    });
  });
});

describe("CaptureEditor note input: Enter, wrap and the copy being typed", () => {

  it("the soft breaks shown are never in the committed text", () => inTurn({
    "the shown text carries a space at each soft break (the wrapLines breaks)": async () => {
      await withMockCtx(async () => {
        const { stage } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        // A long run of words: the box is narrow, so wrapLines breaks it.
        await typeNote("alpha beta gamma delta epsilon zeta eta theta");
        const shown = noteInput()!.value;
        expect(shown).toContain(" ");
        // The committed text is the typed text, unchanged by the display.
        expect(shown.replace(/ +/g, " ")).toBe("alpha beta gamma delta epsilon zeta eta theta");
      });
    },
    "the committed text is exactly what was typed (the shown wrap is display only)": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        const typed = "alpha beta gamma delta epsilon zeta eta theta";
        await typeNote(typed);
        await keyOn(noteInput()!, "Enter");
        await flush();
        expect(markTexts(onMarksChange)[0]).toMatchObject({ type: "text", t: typed });
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("no ghost copy of a committed note is drawn while it is being edited", async () => {
    await withMockCtx(async () => {
      const { container, stage } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("hello");
      await keyOn(noteInput()!, "Enter");
      await flush();
      // F8: committed notes are canvas-only, so the lone DOM note is ever the
      // one being typed - there is no copy that could sit behind the textarea.
      expect(noteEls(container)).toHaveLength(0);
      const dbl = new (win().MouseEvent)("dblclick", { bubbles: true, cancelable: true });
      Object.defineProperties(dbl, { clientX: { value: 130 }, clientY: { value: 200 } });
      await act(() => { stage.dispatchEvent(dbl); });
      await flush();
      expect(noteInput()).not.toBeNull();
      // While editing there is no drawn copy at all: the textarea is the only
      // note element (a fine pointer has no [data-note-live] copy).
      expect(noteEls(container)).toHaveLength(0);
      expect(container.querySelector("[data-note-input]")).not.toBeNull();
    });
  });

  it("a click on a committed note selects it; a drag on it moves it", async () => {
    await withMockCtx(async () => {
      const { stage, container, onMarksChange } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("pick me");
      await keyOn(noteInput()!, "Enter");
      await flush();
      const before = onMarksChange.mock.calls.length;
      // A click: selected, no edit, no commit, no input.
      await clickStage(stage, 125, 200, 2);
      await flush();
      expect(container.querySelector("[data-note-toolbar]")).not.toBeNull();
      expect(noteInput()).toBeNull();
      expect(onMarksChange.mock.calls.length).toBe(before);
      // A drag on its body: moved by 40/20 client px = 100/50 image px.
      await pointer(stage, "pointerdown", { id: 3, x: 125, y: 200 });
      await pointer(stage, "pointermove", { id: 3, x: 165, y: 220 });
      await pointer(stage, "pointerup", { id: 3, x: 165, y: 220 });
      await flush();
      const moved = markTexts(onMarksChange)[0]!;
      expect(moved.x).toBeCloseTo(400, 6);
      expect(moved.y).toBeCloseTo(300, 6);
    });
  });

  it("a double-click then a key appends: no word selection, no data loss", async () => {
    await withMockCtx(async () => {
      const { stage } = await textSetup();
      await clickStage(stage, 120, 200);
      await flush();
      await typeNote("hi");
      await keyOn(noteInput()!, "Enter");
      await flush();
      const dbl = new (win().MouseEvent)("dblclick", { bubbles: true, cancelable: true });
      Object.defineProperties(dbl, { clientX: { value: 125 }, clientY: { value: 200 } });
      await act(() => { stage.dispatchEvent(dbl); });
      await flush();
      const input = noteInput()!;
      // The caret is at the end with nothing selected: the next key appends.
      expect(input.selectionStart).toBe(2);
      expect(input.selectionEnd).toBe(2);
      // Type into it as the browser does: caret at the end, each key inserted.
      await act(() => {
        for (const ch of " there") {
          const input = noteInput()!;
          const at = input.selectionStart ?? input.value.length;
          input.value = input.value.slice(0, at) + ch + input.value.slice(at);
          input.setSelectionRange(at + 1, at + 1);
          input.dispatchEvent(new (win().Event)("input", { bubbles: true }));
        }
      });
      expect(noteInput()!.value).toBe("hi there");
    });
  });

  it("a press on the frame or on the text being typed moves the caret there", () => inTurn({
    "a press on the note's frame places the caret where it was pressed (T4)": async () => {
      await withMockCtx(async () => {
        const { container, stage } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("abcdefgh");
        await flush();
        // The frame element, not the textarea: the caret comes from the point.
        const frame = container.querySelector("[data-region-handle]")!.parentElement as HTMLElement;
        await pointer(frame, "pointerdown", { id: 5, x: 122, y: 202 });
        await flush();
        const input = noteInput()!;
        expect(input.selectionStart).toBeLessThan(3);
      });
    },
    "a press on the copy being typed moves the caret, not the committed note": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        await clickStage(stage, 120, 200);
        await flush();
        await typeNote("hello");
        const calls = onMarksChange.mock.calls.length;
        // A press on the note's body while it is being typed starts no move drag:
        // the committed copy would move under the draft and be written back stale.
        await pointer(stage, "pointerdown", { id: 9, x: 124, y: 204 });
        await pointer(stage, "pointerup", { id: 9, x: 124, y: 204 });
        await flush();
        expect(onMarksChange.mock.calls.length).toBe(calls);
        expect(noteInput()!.value).toBe("hello");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor note flow on a coarse pointer (phone)", () => {
  it("a tap places a note, or selects the one under it", () => inTurn({
    "a tap places a note, typing lands in the docked bar, Enter commits it": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { container, onMarksChange } = await touchNote();
          // The docked bar, not the inline textarea.
          expect(bar()).not.toBeNull();
          expect(document.querySelector("textarea[data-note-input]")).toBeNull();
          // The draft is drawn on the stage while typing.
          expect(container.querySelector("[data-note-live]")).not.toBeNull();
          const input = bar()!.querySelector("input, textarea") as HTMLInputElement;
          await act(() => {
            input.value = "phone note";
            input.dispatchEvent(new (win().Event)("input", { bubbles: true }));
          });
          await keyOn(input, "Enter");
          await flush();
          expect(markTexts(onMarksChange)[0]).toMatchObject({ type: "text", t: "phone note" });
        });
      });
    },
    "a tap on a committed note selects it; the toolbar appears, no new note opens": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { container, stage, onMarksChange } = await touchNote();
          const input = bar()!.querySelector("input, textarea") as HTMLInputElement;
          await act(() => {
            input.value = "tap me";
            input.dispatchEvent(new (win().Event)("input", { bubbles: true }));
          });
          await keyOn(input, "Enter");
          await flush();
          const before = onMarksChange.mock.calls.length;
          // The note is still selected after committing; the Text tool clears that.
          await act(() => (container.querySelector("[data-tool=text]") as HTMLButtonElement).click());
          await flush();
          // First tap: selects it (the toolbar appears), no new note.
          await clickStage(stage, 125, 200);
          await flush();
          expect(container.querySelector("[data-note-toolbar]")).not.toBeNull();
          expect(onMarksChange.mock.calls.length).toBe(before);
          expect(markTexts(onMarksChange)).toHaveLength(1);
          // Second tap on the selected note edits it (the docked bar), no double-tap.
          await clickStage(stage, 125, 200);
          await flush();
          expect(bar()).not.toBeNull();
          expect(markTexts(onMarksChange)).toHaveLength(1);
        });
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor docked note bar (3d)", () => {
  it("a coarse pointer types in the docked bar, a fine one in the note", () => inTurn({
    "coarse pointer: the docked input is shown instead of the inline one, at 16px": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { container } = await touchNote();
          expect(bar()).not.toBeNull();
          const input = document.querySelector("[data-note-bar] [data-note-input]") as HTMLInputElement;
          expect(input).not.toBeNull();
          expect(input.style.fontSize).toBe("16px");
          expect(input.getAttribute("aria-label")).toBe("Note text");
          expect(input.getAttribute("enterkeyhint")).toBe("done");
          expect(input.getAttribute("autocapitalize")).toBe("sentences");
          // the inline input is not rendered (the only input is in the bar)
          expect(container.querySelectorAll("[data-note-input]")).toHaveLength(1);
          // the bar replaces the hint row
          expect(container.querySelector("[data-editor-hint]")).toBeNull();
        });
      });
    },
    "fine pointer keeps the inline input": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          // a fine pointer overrides the coarse stub
          win().matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
          const { stage } = await textSetup();
          await clickStage(stage, 120, 200);
          await flush();
          expect(bar()).toBeNull();
          const input = document.querySelector("[data-note-input]") as HTMLInputElement;
          expect(input).not.toBeNull();
          // D6/B1: always 16 CSS px on screen - the stored 1/scale cancels the fit
          expect(input.style.fontSize).toBe("16px");
        });
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("the bar sits above the keyboard, in both ways a phone reports it", () => inTurn({
    "positions the bar above the keyboard from visualViewport (667 - 400)": async () => {
      await withMockCtx(async () => {
        await withTouch({ vvHeight: 400, innerHeight: 667 }, async () => {
          await touchNote();
          expect(bar()!.style.bottom).toBe("267px");
        });
      });
    },
    "layout-resize reading (vv height = innerHeight) puts the bar at the bottom": async () => {
      await withMockCtx(async () => {
        await withTouch({ vvHeight: 667, innerHeight: 667 }, async () => {
          await touchNote();
          expect(bar()!.style.bottom).toBe("0px");
        });
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Done, a blur and the check button commit; an empty note is dropped", () => inTurn({
    "types live into the note and the keyboard Done commits it": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { container, onMarksChange } = await touchNote();
          const input = document.querySelector("[data-note-input]") as HTMLInputElement;
          await act(() => {
            input.value = "hi there";
            input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
          });
          await flush();
          // live on the image, with a caret, before it is committed
          const live = container.querySelector("[data-note-live]") as HTMLElement;
          expect(live.textContent).toContain("hi there");
          expect(live.querySelector("[data-note-caret]")).not.toBeNull();
          // No text-shadow: it is drawn over the box's own fill, so a halo is
          // only a faint double of the glyphs (the phone showed it above the text).
          expect(live.style.textShadow).toBe("");
          // an uncommitted note is not counted
          expect(container.querySelector("[data-editor-count]")!.textContent).toBe("No marks yet");
          await act(() => {
            input.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
          });
          await flush();
          expect(bar()).toBeNull();
          expect(markTexts(onMarksChange)[0]).toMatchObject({ type: "text", t: "hi there" });
        });
      });
    },
    "dismissing the keyboard (blur) commits the note, and phone shows the count once while typing": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { container, onMarksChange } = await touchNote();
          // F7 while typing: the bar replaces the hint row, and the count is the
          // header's only - one element on phone, not two.
          expect(container.querySelectorAll("[data-editor-count]")).toHaveLength(1);
          const input = document.querySelector("[data-note-bar] [data-note-input]") as HTMLInputElement;
          await act(() => {
            input.value = "blurred";
            input.dispatchEvent(new (win().Event)("input", { bubbles: true }));
          });
          // D14: there is no Esc on touch - losing focus is the commit.
          // React delegates blur as focusout (the component's own comment).
          await act(() => { input.dispatchEvent(new (win().FocusEvent)("focusout", { bubbles: true })); });
          await flush();
          expect(bar()).toBeNull();
          expect(markTexts(onMarksChange)[0]).toMatchObject({ type: "text", t: "blurred" });
        });
      });
    },
    "the check button commits too, and an empty note is dropped": async () => {
      await withMockCtx(async () => {
        await withTouch({}, async () => {
          const { onMarksChange } = await touchNote();
          await act(() => (document.querySelector("[data-note-bar-done]") as HTMLButtonElement).click());
          await flush();
          expect(bar()).toBeNull();
          expect(onMarksChange).toHaveBeenCalledTimes(0);
        });
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

// ---- 3e: Done flattens, plans the encode and uploads -------------------------

/** The mock context plus the calls the flatten path makes (fill, text, toBlob). */
function mockSaveCtx() {
  const base = mockCtx() as ReturnType<typeof mockCtx> & Record<string, any>;
  Object.assign(base, {
    fillStyle: "#000",
    font: "",
    textBaseline: "alphabetic",
    // Like a real font, the width follows the font size set before it.
    measureText: (t: string) => ({ width: t.length * Math.round((parseFloat(/(\d+(?:\.\d+)?)px/.exec(String(base.font))?.[1] ?? "16")) * 0.5) }),
    // The font is recorded with the text, as in mockCtx (F8).
    fillText: (...a: unknown[]) => base.calls.push({ op: "fillText", args: [...a, base.font] }),
    // The note halo: recorded with its colour and width (no-fill notes).
    strokeText: (...a: unknown[]) => base.calls.push({ op: "strokeText", args: [...a, base.strokeStyle, base.lineWidth] }),
    fill: () => base.calls.push({ op: "fill", args: [base.fillStyle] }),
    arcTo: (...a: unknown[]) => base.calls.push({ op: "arcTo", args: a }),
    closePath: () => base.calls.push({ op: "closePath", args: [] }),
    drawImage: (...a: unknown[]) => base.calls.push({ op: "drawImage", args: a }),
  });
  return base;
}

/**
 * Install a save-capable context, a toBlob whose byte size the test chooses, an
 * Image that loads, and a mocked upload fetch. Everything is restored after.
 */
async function withSave(
  opts: { pngSize?: number; jpegSize?: number; upload?: (form: FormData, init?: RequestInit) => Promise<Response> | Response },
  run: (seen: { fetches: { url: string; init?: RequestInit; form?: FormData }[]; unmount: () => void }) => Promise<void>,
) {
  const w = win();
  const ctx = mockSaveCtx();
  const proto = w.HTMLCanvasElement.prototype;
  const savedCtx = Object.getOwnPropertyDescriptor(proto, "getContext");
  const savedBlob = Object.getOwnPropertyDescriptor(proto, "toBlob");
  const savedImage = w.Image;
  const savedFetch = w.fetch;
  // The component calls the bare fetch, which is globalThis's here, not window's.
  const savedGlobalFetch = (globalThis as any).fetch;
  const fetches: { url: string; init?: RequestInit; form?: FormData }[] = [];
  Object.defineProperty(proto, "getContext", { configurable: true, value: () => ctx });
  Object.defineProperty(proto, "toBlob", {
    configurable: true,
    value: (cb: (b: Blob | null) => void, type = "image/png") => {
      const size = type === "image/jpeg" ? (opts.jpegSize ?? 1000) : (opts.pngSize ?? 1000);
      cb(new Blob([new Uint8Array(size)], { type }));
    },
  });
  w.Image = class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 2000;
    naturalHeight = 1000;
    set src(_v: string) {
      setTimeout(() => this.onload?.(), 0);
    }
  };
  const fetchStub = (url: string, init?: RequestInit) => {
    const form = init?.body instanceof FormData ? init.body : undefined;
    fetches.push({ url, init, form });
    if (url === "/my/api/upload/cancel") return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    return Promise.resolve(opts.upload ? opts.upload(form!, init) : new Response(JSON.stringify({ success: true, path: "/tmp/uploads/ctx-1.png" }), { status: 200 }));
  };
  w.fetch = fetchStub;
  (globalThis as any).fetch = fetchStub;
  try {
    await run({ fetches, unmount: () => cleanIt({ withoutJsdom: true }) });
  } finally {
    if (savedCtx) Object.defineProperty(proto, "getContext", savedCtx);
    else delete proto.getContext;
    if (savedBlob) Object.defineProperty(proto, "toBlob", savedBlob);
    else delete proto.toBlob;
    w.Image = savedImage;
    w.fetch = savedFetch;
    (globalThis as any).fetch = savedGlobalFetch;
  }
}

/** Wait for the flatten's image load and the upload settle. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise<void>((r) => setTimeout(r, 1)));
};

describe("CaptureEditor save (3e)", () => {
  it("Done with no marks leaves without uploading", async () => {
    await withSave({}, async ({ fetches }) => {
      const { container, onDone, onCancel } = editor();
      await measure();
      await flush();
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      expect(fetches).toHaveLength(0);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect((onDone.mock.calls[0]![0] as { unchanged?: boolean }).unchanged).toBe(true);
      expect(onCancel).not.toHaveBeenCalled();
    });
  });

  it("D6: the exported stroke width is the on-screen width times natural/client", async () => {
    await withSave({}, async () => {
      const { container, stage } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      const proto = win().HTMLCanvasElement.prototype;
      const ctx = proto.getContext() as ReturnType<typeof mockCtx>;
      // on screen: 4 CSS px (D6)
      const onScreen = (ctx.calls.filter((c) => c.op === "stroke").at(-1)!.args[1] as number);
      expect(onScreen).toBeCloseTo(4, 6);
      ctx.calls.length = 0;
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      // the export draws at image px: 4 / fit(0.4) = 10
      const exported = ctx.calls.filter((c) => c.op === "stroke").at(-1)!.args[1] as number;
      expect(exported).toBeCloseTo(onScreen / 0.4, 6);
    });
  });

  it("F8: the note textarea, the committed note and the export all use NOTE_FAMILY", async () => {
    await withSave({}, async () => {
      const { container, stage } = editor();
      await measure();
      await flush();
      // A note, typed: the textarea's family is the model's.
      await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "t" })); });
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 100 });
      expect(noteInput()!.style.fontFamily).toBe(NOTE_FAMILY);
      const ctx = win().HTMLCanvasElement.prototype.getContext("2d") as ReturnType<typeof mockCtx>;
      ctx.calls.length = 0;
      await typeNote("a wrapped note that is long enough to need more than one line here");
      await keyOn(noteInput()!, "Enter");
      await flush();
      // F8: the committed note is painted on screen with the same family (the
      // font is set right before its fillText calls).
      expect(ctx.calls.filter((c) => c.op === "fillText").length).toBeGreaterThan(0);
      expect((ctx as unknown as { font: string }).font).toContain(NOTE_FAMILY);
      ctx.calls.length = 0;
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      // The export's font for the note is the same family.
      expect((ctx as unknown as { font: string }).font).toContain(NOTE_FAMILY);
    });
  });

  it("F11: with a shape tool active, a drag starting on a note commits a shape", async () => {
    await withMockCtx(async () => {
      const { stage, onMarksChange } = editor();
      await measure();
      await flush();
      // A note first.
      await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "t" })); });
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 100 });
      await typeNote("a note");
      await keyOn(noteInput()!, "Enter");
      await flush();
      const before = markTexts(onMarksChange).length;
      // Rectangle on, then a drag that STARTS on the note.
      await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "r" })); });
      // F8: the note is painted on the canvas - it is hit at its client point
      // (the click at 100,100 opened it, so that point is on it).
      expect(markTexts(onMarksChange).some((m) => m.type === "text")).toBe(true);
      await drag(stage, [{ x: 100, y: 100 }, { x: 160, y: 140 }, { x: 200, y: 180 }]);
      await flush();
      const after = markTexts(onMarksChange);
      expect(after.length).toBe(before + 1);
      expect(after.at(-1)!.type).toBe("rect");
    });
  });

  it("D23: the flattened PNG wraps a note exactly as the screen does, and a shape keeps its image px", async () => {
    await withSave({}, async () => {
      const { container, stage, onMarksChange } = editor();
      await measure();
      await flush();
      // A shape and a note, the note long enough to wrap at its 200px width.
      await drag(stage, [{ x: 100, y: 300 }, { x: 140, y: 300 }, { x: 140, y: 340 }]);
      await flush();
      await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "t" })); });
      await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
      await pointer(stage, "pointerup", { id: 1, x: 100, y: 100 });
      await typeNote("the quick brown fox jumps over the lazy dog again and again and again");
      await keyOn(document.querySelector("[data-note-input]") as HTMLInputElement, "Enter");
      await flush();
      const marks = onMarksChange.mock.calls.at(-1)![0] as unknown as { marks: { type: string; x: number; y: number; w: number; s: number; t?: string }[] };
      const note = marks.marks.find((m) => m.type === "text")!;
      const proto = win().HTMLCanvasElement.prototype;
      const ctx = proto.getContext() as ReturnType<typeof mockCtx> & { calls: { op: string; args: unknown[] }[] };
      // ON SCREEN, at fit 0.4: the note's wrapped lines, from the canvas (the
      // last paint is the screen's - nothing has been exported yet).
      const screenText = ctx.calls.slice(lastPaint(ctx.calls)).filter((c) => c.op === "fillText").map((c) => c.args[0] as string);
      expect(screenText.length).toBeGreaterThan(1);
      ctx.calls.length = 0;
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      // IN THE PNG, at exportScale 1 (2000x1000, under the cap): the note is
      // wrapped with the same text and nothing lost. The wrap happens in image
      // px at the note's own s, so the scale cannot change it: the export's
      // lines are the screen's, however many lines a given font metric makes.
      const texts = ctx.calls.filter((c) => c.op === "fillText");
      const squash = (lines: string[]) => lines.join("").replace(/\s+/g, "");
      expect(squash(texts.map((c) => c.args[0] as string))).toBe(squash([note.t!]));
      expect(texts.length).toBeGreaterThan(1);
      // The stored mark is in image px at its own s: the drawn x is
      // (x + NOTE_PAD * s) * exportScale.
      expect(texts[0]!.args[1]).toBeCloseTo((note.x + 8 * note.s) * 1, 0);
      // The shape was painted in the export too (halo + colour strokes).
      expect(ctx.calls.filter((c) => c.op === "stroke").length).toBeGreaterThan(0);
    });
  });

  it("the exported note has no box: the picture shows through, with a halo at the glyphs", () => inTurn({
    "the exported PNG paints a note with no box fill and a dark halo under every line": async () => {
      await withSave({}, async () => {
        const { container, stage } = editor();
        await measure();
        await flush();
        await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "t" })); });
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 100 });
        await typeNote("a note long enough to wrap onto more than one line here");
        await keyOn(noteInput()!, "Enter");
        await flush();
        const ctx = win().HTMLCanvasElement.prototype.getContext("2d") as unknown as { calls: { op: string; args: unknown[] }[] };
        ctx.calls.length = 0;
        await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
        await settle();
        const calls = ctx.calls;
        // The export starts from the original image...
        const img = calls.findIndex((c) => c.op === "drawImage");
        expect(img).toBeGreaterThanOrEqual(0);
        const after = calls.slice(img + 1);
        // ...and nothing fills a box over it: a note is text only (the user: not always on black).
        expect(after.filter((c) => c.op === "fill")).toEqual([]);
        const texts = after.filter((c) => c.op === "fillText");
        expect(texts.length).toBeGreaterThan(1);
        // Each line: the dark halo stroke right before the colour fill, same text and place.
        for (const t of texts) {
          const prev = after[after.indexOf(t) - 1]!;
          expect(prev.op).toBe("strokeText");
          expect(prev.args.slice(0, 3)).toEqual(t.args.slice(0, 3));
          expect(prev.args[3]).toBe(NOTE_HALO_COLOR);
          expect(prev.args[4]).toBeGreaterThan(0);
        }
      });
    },
    "export pixels: inside a note's box away from its glyphs is the ORIGINAL pixel; a glyph edge is darker (the halo)": async () => {
      await withSave({}, async () => {
        // A software canvas with real RGBA pixels per <canvas> (jsdom draws none):
        // drawImage paints the original as one known colour; a glyph is its
        // measured box; strokeText paints that box grown by lineWidth/2 (the halo
        // ring round the glyph); fill() paints the path's box. getImageData reads back.
        const ORIGINAL = [200, 220, 240];
        const parse = (c: string): [number, number, number, number] | null => {
          if (!c || c === "transparent") return null;
          const hex = /^#([0-9a-f]{6})$/i.exec(c);
          if (hex) { const n = parseInt(hex[1]!, 16); return [n >> 16, (n >> 8) & 255, n & 255, 1]; }
          const m = /rgba?\(([^)]+)\)/.exec(c);
          if (m) { const p = m[1]!.split(",").map((v) => parseFloat(v)); return [p[0]!, p[1]!, p[2]!, p[3] ?? 1]; }
          return null;
        };
        class Raster {
          data: Uint8ClampedArray; w: number; h: number;
          m = [1, 0, 0, 1, 0, 0]; stack: number[][] = []; pts: [number, number][] = [];
          font = ""; fillStyle = "#000"; strokeStyle = "#000"; lineWidth = 1; textBaseline = "alphabetic"; lineCap = "butt"; lineJoin = "miter";
          constructor(public canvas: HTMLCanvasElement) { this.w = Math.max(1, canvas.width); this.h = Math.max(1, canvas.height); this.data = new Uint8ClampedArray(this.w * this.h * 4); }
          px() { return parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? "16"); }
          measureText(t: string) { return { width: t.length * Math.round(this.px() * 0.5) }; }
          save() { this.stack.push([...this.m]); } restore() { this.m = this.stack.pop() ?? [1, 0, 0, 1, 0, 0]; }
          setTransform(a: number, b: number, c: number, d: number, e: number, f: number) { this.m = [a, b, c, d, e, f]; }
          translate(x: number, y: number) { this.m[4]! += x * this.m[0]!; this.m[5]! += y * this.m[3]!; }
          scale(x: number, y: number) { this.m[0]! *= x; this.m[3]! *= y; }
          at(x: number, y: number): [number, number] { return [this.m[0]! * x + this.m[4]!, this.m[3]! * y + this.m[5]!]; }
          rect(x0: number, y0: number, x1: number, y1: number, color: string) {
            const c = parse(color); if (!c) return;
            const [ax, ay] = this.at(x0, y0), [bx, by] = this.at(x1, y1);
            for (let y = Math.max(0, Math.floor(ay)); y < Math.min(this.h, Math.ceil(by)); y++)
              for (let x = Math.max(0, Math.floor(ax)); x < Math.min(this.w, Math.ceil(bx)); x++) {
                const i = (y * this.w + x) * 4;
                for (let k = 0; k < 3; k++) this.data[i + k] = Math.round(this.data[i + k]! * (1 - c[3]) + c[k]! * c[3]);
                this.data[i + 3] = 255;
              }
          }
          drawImage() { for (let i = 0; i < this.data.length; i += 4) { this.data.set(ORIGINAL, i); this.data[i + 3] = 255; } }
          clearRect() {}
          fillText(t: string, x: number, y: number) { this.rect(x, y, x + this.measureText(t).width, y + this.px(), this.fillStyle); }
          strokeText(t: string, x: number, y: number) { const g = this.lineWidth / 2; this.rect(x - g, y - g, x + this.measureText(t).width + g, y + this.px() + g, this.strokeStyle); }
          beginPath() { this.pts = []; } moveTo(x: number, y: number) { this.pts.push([x, y]); } lineTo(x: number, y: number) { this.pts.push([x, y]); }
          arcTo(x1: number, y1: number, x2: number, y2: number) { this.pts.push([x1, y1], [x2, y2]); }
          fill() { if (!this.pts.length) return; const xs = this.pts.map((p) => p[0]), ys = this.pts.map((p) => p[1]); this.rect(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), this.fillStyle); }
          closePath() {} stroke() {} ellipse() {}
          getImageData(x: number, y: number, w: number, h: number) {
            const out = new Uint8ClampedArray(w * h * 4);
            for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) { const i = ((y + yy) * this.w + (x + xx)) * 4; out.set(this.data.subarray(i, i + 4), (yy * w + xx) * 4); }
            return { data: out, width: w, height: h };
          }
        }
        const rasters = new Map<HTMLCanvasElement, Raster>();
        const proto = win().HTMLCanvasElement.prototype;
        Object.defineProperty(proto, "getContext", { configurable: true, value(this: HTMLCanvasElement) { let r = rasters.get(this); if (!r || r.w !== Math.max(1, this.width) || r.h !== Math.max(1, this.height)) { r = new Raster(this); rasters.set(this, r); } return r; } });

        const { container, stage, onMarksChange } = editor();
        await measure();
        await flush();
        await act(() => { stage.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "t" })); });
        await pointer(stage, "pointerdown", { id: 1, x: 100, y: 100 });
        await pointer(stage, "pointerup", { id: 1, x: 100, y: 100 });
        await typeNote("short note");
        await keyOn(noteInput()!, "Enter");
        await flush();
        const note = (onMarksChange.mock.calls.at(-1)![0] as unknown as { marks: TextMark[] }).marks.find((m) => m.type === "text")!;
        await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
        await settle();
        // The export canvas: the one at the export size (2000x1000, exportScale 1).
        const out = [...rasters.values()].find((r) => r.w === 2000 && r.h === 1000)!;
        expect(out).toBeDefined();
        const pixel = (x: number, y: number) => Array.from(out.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3));
        const lum = (p: number[]) => 0.2126 * p[0]! + 0.7152 * p[1]! + 0.0722 * p[2]!;
        const pad = NOTE_PAD * note.s;
        const font = NOTE_FONT * note.s;
        const textW = "short note".length * Math.round(font * 0.5);
        // (a) inside the box, away from any glyph (and its halo): the right end of
        // the box past the text, and the bottom padding - the ORIGINAL pixel.
        expect(note.x + note.w - pad / 2).toBeGreaterThan(note.x + pad + textW + font * NOTE_HALO);
        expect(pixel(note.x + note.w - pad / 2, note.y + note.h / 2)).toEqual(ORIGINAL);
        expect(pixel(note.x + note.w / 2, note.y + note.h - 1)).toEqual(ORIGINAL);
        // (b) a glyph edge: just outside the glyph's left edge, inside the halo ring - darker than the original.
        const edge = pixel(note.x + pad - (font * NOTE_HALO) / 4, note.y + pad + font / 2);
        expect(lum(edge)).toBeLessThan(lum(ORIGINAL) * 0.6);
        // And the glyph itself is the note's colour, not the halo.
        expect(pixel(note.x + pad + 2, note.y + pad + font / 2)).toEqual(Array.from(parse(note.c)!.slice(0, 3)));
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Done with marks posts multipart as ctx-<uuid>.png and reports path/url/marker", async () => {
    await withSave({}, async ({ fetches }) => {
      const { container, stage, onDone } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      expect(fetches).toHaveLength(1);
      expect(fetches[0]!.url).toBe("/my/api/upload");
      expect(fetches[0]!.init?.method).toBe("POST");
      const file = fetches[0]!.form!.get("file") as File;
      expect(file.name).toMatch(/^ctx-[0-9a-f-]{36}\.png$/);
      expect(file.type).toBe("image/png");
      expect(onDone).toHaveBeenCalledTimes(1);
      const save = onDone.mock.calls[0]![0] as { path: string; url: string; marker: string };
      expect(save.path).toBe("/tmp/uploads/ctx-1.png");
      expect(save.url).toBe("/my/api/upload-list/ctx-1.png");
      expect(save.marker).toBe("[image: /tmp/uploads/ctx-1.png]");
    });
  });

  it("a failed upload shows E6, keeps the marks, does not call onDone, and cancels the id", async () => {
    await withSave({ upload: () => new Response(JSON.stringify({ success: false, error: "disk full" }), { status: 500 }) }, async ({ fetches }) => {
      const { container, stage, onDone } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      const box = container.querySelector("[data-editor-error]") as HTMLElement;
      expect(box).not.toBeNull();
      expect(box.textContent).toBe("Couldn't save the edited capture. Try again, or Cancel to use the original.");
      expect(onDone).not.toHaveBeenCalled();
      // the marks are kept
      expect(container.querySelector("[data-editor-count]")!.textContent).toBe("1 mark");
      // and the editor is usable again
      expect((container.querySelector("[data-editor-done]") as HTMLButtonElement).disabled).toBe(false);
      // and the id is cancelled, so nothing the server wrote is orphaned
      const file = fetches[0]!.form!.get("file") as File;
      const id = file.name.slice(4, -4);
      const cancel = fetches.filter((f) => f.url === "/my/api/upload/cancel");
      expect(cancel).toHaveLength(1);
      expect(cancel[0]!.init?.keepalive).toBe(true);
      expect(JSON.parse(String(cancel[0]!.init?.body))).toEqual({ id });
    });
  });

  it("Cancel during Saving aborts the upload and sends the keepalive cancel with the same id", async () => {
    let seenSignal: AbortSignal | undefined;
    await withSave(
      {
        // an upload that never answers until aborted
        upload: (_form, init) =>
          new Promise<Response>((_resolve, reject) => {
            seenSignal = init?.signal ?? undefined;
            init?.signal?.addEventListener?.("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          }),
      },
      async ({ fetches }) => {
        const { container, stage } = editor();
        await measure();
        await flush();
        await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
        await flush();
        await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
        await settle();
        expect(container.querySelector("[data-editor-done]")!.textContent).toBe("Saving...");
        const file = fetches[0]!.form!.get("file") as File;
        const id = file.name.slice(4, -4);
        await act(() => (container.querySelector("[data-editor-cancel]") as HTMLButtonElement).click());
        await settle();
        expect(seenSignal?.aborted).toBe(true);
        const cancel = fetches.find((f) => f.url === "/my/api/upload/cancel")!;
        expect(cancel).toBeDefined();
        expect(cancel.init?.keepalive).toBe(true);
        expect(JSON.parse(String(cancel.init?.body))).toEqual({ id });
      },
    );
  });

  it("an over-limit PNG from a non-JPEG source falls to JPEG, and the name ends .jpg", async () => {
    await withSave({ pngSize: 11 * 1024 * 1024, jpegSize: 1000 }, async ({ fetches }) => {
      const { container, stage } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
      await settle();
      const file = fetches[0]!.form!.get("file") as File;
      expect(file.name).toMatch(/^ctx-[0-9a-f-]{36}\.jpg$/);
      expect(file.type).toBe("image/jpeg");
    });
  });

  it("Cancel with marks confirms inline: Discard does not upload, Keep editing returns", async () => {
    await withSave({}, async ({ fetches }) => {
      const { container, stage, onCancel } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      await act(() => (container.querySelector("[data-editor-cancel]") as HTMLButtonElement).click());
      await flush();
      const confirmBox = container.querySelector("[data-editor-confirm]") as HTMLElement;
      expect(confirmBox).not.toBeNull();
      expect(confirmBox.textContent).toContain("Discard 1 mark?");
      // Keep editing takes focus and returns
      expect(document.activeElement).toBe(container.querySelector("[data-editor-keep]"));
      await act(() => (container.querySelector("[data-editor-keep]") as HTMLButtonElement).click());
      await flush();
      expect(container.querySelector("[data-editor-confirm]")).toBeNull();
      expect(onCancel).not.toHaveBeenCalled();
      // Discard leaves without uploading
      await act(() => (container.querySelector("[data-editor-cancel]") as HTMLButtonElement).click());
      await flush();
      await act(() => (container.querySelector("[data-editor-discard]") as HTMLButtonElement).click());
      await settle();
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(fetches).toHaveLength(0);
    });
  });
});

// ---- 3f: the sheet layout (§3h.1) -------------------------------------------

/** Stub matchMedia for one test: only the 1024px breakpoint answers `wide`. */
async function withWidth(wide: boolean, run: () => Promise<void>) {
  const w = win();
  const saved = w.matchMedia;
  w.matchMedia = (query: string) => ({
    matches: query.includes("min-width: 1024px") ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  });
  try {
    await run();
  } finally {
    w.matchMedia = saved;
  }
}

const q = (container: HTMLElement, sel: string) => container.querySelector(sel) as HTMLElement | null;
/** The classes of an element, as a set of tokens (jsdom has no layout to measure). */
const classes = (el: HTMLElement) => new Set(el.className.split(/\s+/));

describe("CaptureEditor sheet layout (3f)", () => {
  it("Undo and Done stay outside the rail that scrolls", () => inTurn({
    "at a narrow width renders the header Cancel, the rail groups and pinned Undo + Done": async () => {
      await withWidth(false, async () => {
        const { container } = editor();
        await measure();
        await flush();
        // The header holds Cancel and the count - no title (the Capture dialog has one).
        expect(q(container, "[data-editor-cancel]")!.textContent).toBe("Cancel");
        expect(q(container, "[data-editor-header]")!.textContent).not.toContain("Edit capture");
        expect(q(container, "[data-editor-header] [data-editor-count]")).not.toBeNull();
        const railRow = q(container, "[data-editor-rail-row]")!;
        expect(railRow).not.toBeNull();
        const rail = q(container, "[data-editor-rail-scroll]")!;
        for (const id of ["tool", "color", "view"]) expect(rail.querySelector(`[data-rail-group="${id}"]`)).not.toBeNull();
        expect(rail.querySelector("[data-tool=draw]")).not.toBeNull();
        expect(rail.querySelector("[data-tool=text]")).not.toBeNull();
        expect(rail.querySelectorAll("[data-swatch]")).toHaveLength(4);
        // Fingers: every dot sits in a 44x44 target.
        for (const d of Array.from(rail.querySelectorAll("[data-swatch]")) as HTMLElement[]) expect(classes(d).has("min-h-11")).toBe(true);
        expect(rail.querySelector("[data-editor-fit]")).not.toBeNull();
        // the pinned pair lives in the row, beside the rail
        expect(railRow.querySelector("[data-editor-undo]")).not.toBeNull();
        expect(railRow.querySelector("[data-editor-done]")).not.toBeNull();
        // the rail's scroll rules
        const c = classes(rail);
        for (const cls of ["overflow-x-auto", "snap-x", "snap-proximity", "overscroll-x-contain"]) expect(c.has(cls)).toBe(true);
        expect(rail.className).toContain("[touch-action:pan-x]");
        expect(rail.querySelectorAll("[data-rail-group]")).toHaveLength(3);
        for (const g of Array.from(rail.querySelectorAll("[data-rail-group]"))) expect(classes(g as HTMLElement).has("snap-start")).toBe(true);
        // Row B is the hint only
        expect(q(container, "[data-editor-hint]")!.textContent).toContain("Drag to draw");
        // the bottom padding leaves room for the home indicator
        expect(q(container, "[data-editor-hint]")!.parentElement!.className).toContain("env(safe-area-inset-bottom)");
      });
    },
    "Undo and Done are siblings of the rail, never inside the scroll container": async () => {
      await withWidth(false, async () => {
        const { container } = editor();
        await measure();
        await flush();
        const rail = q(container, "[data-editor-rail-scroll]")!;
        expect(rail.contains(q(container, "[data-editor-undo]"))).toBe(false);
        expect(rail.contains(q(container, "[data-editor-done]"))).toBe(false);
        // and they are 44x44 targets
        for (const sel of ["[data-editor-undo]", "[data-editor-done]", "[data-editor-fit]", "[data-editor-clear]"]) {
          const c = classes(q(container, sel)!);
          expect(c.has("min-h-11") && c.has("min-w-11")).toBe(true);
        }
        expect(q(container, "[data-editor-undo]")!.getAttribute("aria-label")).toBe("Undo");
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("at a wide width the desktop toolbar and footer still render", async () => {
    await withWidth(true, async () => {
      const { container } = editor();
      await measure();
      await flush();
      expect(q(container, "[data-editor-rail-row]")).toBeNull();
      expect(q(container, "[role=toolbar]")).not.toBeNull();
      expect(q(container, "[data-editor-cancel]")!.getAttribute("aria-label")).toBe("Cancel");
      expect(q(container, "[data-editor-fit]")).not.toBeNull();
      expect(q(container, "[data-editor-zoom]")!.textContent).toBe("Fit");
      // The four dots are inline in the toolbar, with a mouse: the bare 28px dot.
      const dots = Array.from(container.querySelectorAll("[role=toolbar] [data-swatch]")) as HTMLElement[];
      expect(dots).toHaveLength(4);
      for (const d of dots) expect(classes(d).has("min-h-11")).toBe(false);
    });
  });

  it("the rail's fades follow its overflow; Clear all is its last item", () => inTurn({
    "on a phone the rail's fades follow its overflow as it scrolls": async () => {
      await withWidth(false, async () => {
        const { container } = editor();
        await measure();
        await flush();
        const rail = q(container, "[data-editor-rail-scroll]")!;
        const box = (scrollWidth: number, clientWidth: number, scrollLeft: number) => {
          Object.defineProperty(rail, "scrollWidth", { value: scrollWidth, configurable: true });
          Object.defineProperty(rail, "clientWidth", { value: clientWidth, configurable: true });
          Object.defineProperty(rail, "scrollLeft", { value: scrollLeft, configurable: true, writable: true });
        };
        const after = async () => {
          // The scroll listener coalesces into one rAF: capture it and run it.
          let queued: ((t: number) => void) | null = null;
          const restore = takeTimersOf("/CaptureEditor.client.tsx", "requestAnimationFrame", (_real, cb) => { queued = cb; return 1; });
          try {
            await act(() => { rail.dispatchEvent(new (win().Event)("scroll")); });
            await act(() => queued?.(0));
          } finally {
            restore();
          }
          await settle();
          return q(container, "[data-editor-rail]")!.getAttribute("data-overflow");
        };
        const fades = () => Array.from(container.querySelectorAll("[data-rail-fade]")).map((f) => f.getAttribute("data-rail-fade"));
        // More lies to the right: the end fade is there (it was gated on desktop).
        box(600, 300, 0);
        expect(await after()).toBe("end");
        expect(fades()).toEqual(["end"]);
        // At the right end only the start fade is left, then none at all.
        box(600, 300, 300);
        expect(await after()).toBe("start");
        expect(fades()).toEqual(["start"]);
        box(300, 300, 0);
        expect(await after()).toBe("none");
        expect(fades()).toEqual([]);
      });
    },
    "Clear all is the last rail item, and a non-overflowing rail shows no fade": async () => {
      await withWidth(false, async () => {
        const { container } = editor();
        await measure();
        await flush();
        const rail = q(container, "[data-editor-rail-scroll]")!;
        const items = rail.querySelectorAll("button");
        expect(items[items.length - 1]!.getAttribute("data-editor-clear")).not.toBeNull();
        // the jsdom/happy-dom rail has no layout: scrollWidth 0 <= clientWidth 0 means no overflow,
        // so it is left at the start with no edge fades (railOverflow's own rule)
        expect(q(container, "[data-editor-rail]")!.getAttribute("data-overflow")).toBe("none");
        expect(rail.scrollLeft).toBe(0);
        expect(q(container, "[data-rail-fade=start]")).toBeNull();
        expect(q(container, "[data-rail-fade=end]")).toBeNull();
      });
    },
  }, () => cleanIt({ withoutJsdom: true })));

});

describe("CaptureEditor unmount during Saving (E5)", () => {
  it("aborts the upload and sends the keepalive cancel with the same id", async () => {
    let seenSignal: AbortSignal | undefined;
    await withSave(
      {
        upload: (_form, init) =>
          new Promise<Response>((_resolve, reject) => {
            seenSignal = init?.signal ?? undefined;
            init?.signal?.addEventListener?.("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          }),
      },
      async ({ fetches, unmount }) => {
        const { stage, container } = editor();
        await measure();
        await flush();
        await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
        await flush();
        await act(() => (container.querySelector("[data-editor-done]") as HTMLButtonElement).click());
        await settle();
        expect(seenSignal).toBeDefined();
        expect(seenSignal!.aborted).toBe(false);
        const file = fetches[0]!.form!.get("file") as File;
        const id = file.name.slice(4, -4);
        unmount();
        await settle();
        expect(seenSignal!.aborted).toBe(true);
        const cancel = fetches.find((f) => f.url === "/my/api/upload/cancel");
        expect(cancel).toBeDefined();
        expect(cancel!.init?.keepalive).toBe(true);
        expect(JSON.parse(String(cancel!.init?.body))).toEqual({ id });
      },
    );
  });
});

// ---- T29: focus returns to the stage after a note or Keep editing -----------

describe("CaptureEditor focus returns to the stage (T29)", () => {
  /** Open a note with the Text tool and type into it. */
  const openNote = async (stage: HTMLElement, text = "hi") => {
    await clickStage(stage, 120, 200);
    await flush();
    await typeNote(text);
    expect(document.activeElement).toBe(noteInput());
  };

  it("T29: ending a note by Enter, Esc or the note bar focuses the stage", () => inTurn({
    "T29: Enter in the note commits it and focuses the stage, not BODY": async () => {
      await withMockCtx(async () => {
        const { stage, onMarksChange } = await textSetup();
        await openNote(stage);
        await keyOn(noteInput()!, "Enter");
        await flush();
        expect(noteInput()).toBeNull();
        expect(markTexts(onMarksChange).map((m) => m.t)).toEqual(["hi"]);
        expect(document.activeElement).toBe(stage);
      });
    },
    "T29: Esc in the note drops it and focuses the stage": async () => {
      await withMockCtx(async () => {
        const { stage } = await textSetup();
        await openNote(stage);
        await keyOn(noteInput()!, "Escape");
        await flush();
        expect(noteInput()).toBeNull();
        expect(document.activeElement).toBe(stage);
      });
    },
    ...Object.fromEntries((["Done typing", "Enter"] as const).map((how) => [
      `T29: coarse pointer - ${how} in the note bar commits and focuses the stage`, async () => {
        await withTouch({}, async () => {
          await withMockCtx(async () => {
            const { stage, onMarksChange } = await touchNote();
            await typeNote("t");
            if (how === "Enter") await keyOn(noteInput()!, "Enter");
            else await act(() => { (document.querySelector("[data-note-bar-done]") as HTMLButtonElement).click(); });
            await flush();
            expect(bar()).toBeNull();
            expect(markTexts(onMarksChange).map((m) => m.t)).toEqual(["t"]);
            expect(document.activeElement).toBe(stage);
          });
        });
      }
    ])),
  }, () => cleanIt({ withoutJsdom: true })));

  it("T29: a blur commit (a click elsewhere) leaves focus where the click put it", async () => {
    await withMockCtx(async () => {
      const { stage, container, onMarksChange } = await textSetup();
      await openNote(stage);
      const tool = container.querySelector('[data-tool="text"]') as HTMLButtonElement;
      // Focus moves to the clicked control, then React sees the input's blur
      // (delegated as focusout; happy-dom does not send it on focus()).
      const input = noteInput()!;
      await act(() => { tool.focus(); });
      await act(() => { input.dispatchEvent(new (win().FocusEvent)("focusout", { bubbles: true })); });
      await flush();
      expect(noteInput()).toBeNull();
      expect(markTexts(onMarksChange).map((m) => m.t)).toEqual(["hi"]);
      expect(document.activeElement).toBe(tool);
    });
  });

  it("T29: Keep editing hides the confirm and focuses the stage, not Undo", async () => {
    await withSave({}, async () => {
      const { container, stage, onCancel } = editor();
      await measure();
      await flush();
      await drag(stage, [{ x: 100, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }]);
      await flush();
      await act(() => (container.querySelector("[data-editor-cancel]") as HTMLButtonElement).click());
      await flush();
      const keep = container.querySelector("[data-editor-keep]") as HTMLButtonElement;
      expect(document.activeElement).toBe(keep);
      await act(() => keep.click());
      await flush();
      expect(container.querySelector("[data-editor-confirm]")).toBeNull();
      expect(onCancel).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(stage);
    });
  });
});
