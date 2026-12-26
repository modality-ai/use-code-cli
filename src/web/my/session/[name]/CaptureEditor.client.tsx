/**
 * Capture editor (OQ-28, selector-picker-capture-edit.md §3b, §3c, §3h.1, D16):
 * the captured image on a dark stage with a marks canvas above it. Draw is a
 * stroke in image px, rendered as a dark halo under the colour; Text places
 * floating notes that can be typed, moved, re-opened, selected and deleted;
 * Undo and Clear all share one history, where a clear is a single step.
 *
 * Leaf client module: it imports the pure rules from capture-edit-model and the
 * zoom maths from SelectorPickerModel, never a sibling .client.tsx (hydration
 * parity).
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { contextImageApi, isAbortError, newContextId } from "./context-image";
import { useMediaQuery } from "./project-sessions";
import { railOverflow, type RailOverflow } from "./SelectorPickerModel";
import { useRegionDrag } from "../../../../lib/ui/organisms/useRegionDrag";
import { RegionSelection } from "../../../../lib/ui/organisms/DesktopRegionSelect";
import { HANDLES, type Handle } from "./desktop-preview";
import { CaptureIcon } from "./capture-icons";
import { MAX_UPLOAD_BYTES } from "../../../../config/constants";
import { clampZoom, ZOOM_MAX, zoomAt, zoomStep, wheelZoomFactor, type CaptureData, type PreviewView } from "./SelectorPickerModel";
import {
  canUndo,
  clearMarks,
  gestureCancel,
  gestureDown,
  gestureMove,
  gestureUp,
  IDLE_GESTURE,
  markCount,
  noteAt,
  noteBox,
  noteSizeFor,
  noteStyle,
  noteHaloShadow,
  strokeWidthFor,
  pushMarks,
  removeMark,
  replaceMark,
  scaleFor,
  strokePasses,
  paintMark,
  paintNote,
  shapeBox,
  markBox,
  hitMark,
  resizeMark,
  type Pt,
  dockBottom,
  drawingList,
  editLimit,
  exportPlan,
  scaledCaption,
  type ExportStep,
  undoMarks,
  NOTE_FAMILY,
  NOTE_FONT,
  NOTE_LINE,
  NOTE_PAD,
  NOTE_RADIUS,
  contentHeight,
  noteInnerWidth,
  wrapLines,
  caretOffsetAt,
  type EditMarks,
  type GestureState,
  type Mark,
  type MarkHistory,
  type PenMark,
  type TextMark,
} from "./capture-edit-model";

/** What Done reports: the new capture, or the original untouched. */
export interface CaptureSave {
  path: string;
  url: string;
  marker: string;
  /** The marks the save flattened, so the caller never reads an older copy. */
  marks: EditMarks;
  /** E7b: the export had to be scaled to fit the canvas. */
  caption?: string;
  /** True when nothing was uploaded (no marks). */
  unchanged?: boolean;
}

export interface CaptureEditorProps {
  /** The original capture: the source of the image and of its pixel size (D8). */
  original: CaptureData;
  /** The marks so far (committed + the note being typed, in later slices). */
  marks: EditMarks;
  onCancel: () => void;
  onDone: (save: CaptureSave) => void;
  onMarksChange: (next: EditMarks) => void;
  /** The polite announcement channel (optional in isolated use). */
  announce?: (message: string) => void;
  /** The urgent channel, for E6 (optional in isolated use). */
  shout?: (message: string) => void;
  /** Filled with requestCancel so the picker's backdrop and X run the
   * discard prompt instead of closing and dropping the marks. */
  cancelRef?: { current: (() => void) | null };
}

/** Fit-to-width scale (display px per image px) for an image in a stage. */
export function fitScale(naturalW: number, clientW: number): number {
  return scaleFor(clientW, naturalW);
}

/** The editor's colours (§3b), red first. */
const COLORS = ["#ff4d4f", "#ffd43b", "#4dacb2", "#ffffff"] as const;
const COLOR_NAMES = ["Red", "Yellow", "Teal", "White"] as const;

/** The five tools; Draw is the default. */
type Tool = "select" | "draw" | "rect" | "ellipse" | "text";
const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: "select", label: "Select", key: "V" },
  { id: "draw", label: "Draw", key: "D" },
  { id: "rect", label: "Rectangle", key: "R" },
  { id: "ellipse", label: "Ellipse", key: "O" },
  { id: "text", label: "Text", key: "T" },
];
// A phone has no click, double-click, Enter or Shift - the touch wording
// says what a finger can actually do.
const HINT: Record<Tool, string> = {
  select: "Click a mark to select it. Drag to move, a handle to resize, Delete removes it.",
  draw: "Drag to draw around what matters.",
  rect: "Drag out a rectangle. Shift keeps it square.",
  ellipse: "Drag out an ellipse. Shift keeps it a circle.",
  text: "Click to place a note. Enter to finish, drag to move, double-click to change it.",
};
const TOUCH_HINT: Record<Tool, string> = {
  select: "Tap a mark to select it. Drag to move, a handle to resize.",
  draw: "Drag to draw around what matters.",
  rect: "Drag out a rectangle.",
  ellipse: "Drag out an ellipse.",
  text: "Tap to place a note. Tap a note to select it, tap again to edit.",
};
const hintFor = (tool: Tool, coarse: boolean) => (coarse ? TOUCH_HINT : HINT)[tool];
/** An 18px stroke icon in currentColor (the Duet design's tool set, capture-icons.tsx). */
function ToolIcon({ id }: { id: Tool }) {
  return <CaptureIcon name={id} />;
}

const BTN =
  "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-surface px-3.5 text-sm text-text-primary hover:enabled:bg-border/30 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";
// The selected tool keeps its look even under the pointer (aria-pressed after hover).
const PRESSED = "aria-pressed:bg-teal-soft aria-pressed:text-accent-collaboration";
const TOOL = `inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-sm ${PRESSED}`;
// The filled primary: its own string, never BTN + overrides - the CSS order of
// .bg-surface vs .bg-accent-collaboration is not ours to rely on (it loses).
// The ink on the accent comes from the theme (accent-ink: white in light,
// dark in dark mode), so the pair stays at WCAG AA where the accent is light.
const BTN_FILLED =
  "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-accent-collaboration bg-accent-collaboration px-3.5 text-sm text-accent-ink hover:enabled:brightness-110 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";

/** The toolbar's borderless icons: a visible focus ring, a 44px touch target. */
const ICON =
  `inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md text-sm text-text-primary hover:enabled:bg-border/30 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${PRESSED}`;

/** A note being typed: a new one, or a committed one reopened for editing. */
interface NoteEdit {
  text: string;
  x: number;
  y: number;
  /** D17: the box, in image px (the top-left is x/y). */
  w: number;
  h: number;
  c: string;
  s: number;
  /** The committed mark's index when editing an existing note; null for a new one. */
  index: number | null;
  /** D17: the draft box while a create/move/resize drag is in progress; null otherwise. */
  box?: { x: number; y: number; w: number; h: number } | null;
}

export default function CaptureEditor({ original, marks, onCancel, onDone, onMarksChange, announce, shout, cancelRef }: CaptureEditorProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [natural, setNatural] = useState(() => ({
    w: original.pixels?.width ?? 0,
    h: original.pixels?.height ?? 0,
  }));
  const [zoom, setZoom] = useState(1);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  // Seeded from the prop: the adopt effect below skips the prop it already has.
  const [history, setHistory] = useState<MarkHistory>(() => ({ marks: [...marks.marks], past: [] }));
  const [tool, setTool] = useState<Tool>("draw");
  const [color, setColor] = useState<string>(COLORS[0]);
  const [typing, setTyping] = useState<NoteEdit | null>(null);
  // Coarse pointer (touch): notes are typed in the docked bar (D14, §3h.3).
  const [coarse, setCoarse] = useState(false);
  // The capture is edited on the image canvas at its own pixel size.
  const canEdit = editLimit(original.pixels ?? { width: 0, height: 0 }, original.mode);
  const exportScale = canEdit.kind === "scale" ? canEdit.scale : 1;
  // How far the docked bar sits above the window bottom (the keyboard height).
  const [dock, setDock] = useState(0);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const gesture = useRef<GestureState>(IDLE_GESTURE);
  /** The rect/ellipse being dragged out: its origin, the box so far, and Shift. */
  const shapeDrag = useRef<{ from: Pt; box: { x: number; y: number; w: number; h: number }; square: boolean } | null>(null);
  /**
   * The stroke being drawn (§3b): its points and the last pointer event, drawn
   * imperatively on the next animation frame so a move never re-renders.
   */
  const live = useRef<{ pts: { x: number; y: number }[]; frame: number | null; queued: { clientX: number; clientY: number }[] }>({ pts: [], frame: null, queued: [] });
  /**
   * One call per frame (rAF), or at once where the DOM has no rAF (jsdom):
   * the coalescing is a browser optimisation, never a correctness dependency.
   */
  const nextFrame = (fn: () => void): number | null => {
    if (typeof window.requestAnimationFrame === "function") return window.requestAnimationFrame(fn);
    // No rAF (jsdom): run at once and report no frame, so the ref stays null.
    fn();
    return null;
  };
  const dropFrame = (id: number | null) => {
    if (id !== null && id !== 0 && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(id);
  };
  /** Pan (§3b) is coalesced to one scroll update per frame, and clamped. */
  const panFrame = useRef<number | null>(null);
  const panPending = useRef({ dx: 0, dy: 0 });
  const committed = useRef<EditMarks>(marks);
  /** Saving: the Done flight (its AbortController + the ctx id to cancel by). */
  const [saving, setSaving] = useState(false);
  const flight = useRef<{ controller: AbortController; id: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const mounted = useRef(true);
  // §3h.1: the sheet layout below 1024px, decided like the picker does.
  const desktop = useMediaQuery("(min-width: 1024px)");
  const railRef = useRef<HTMLDivElement | null>(null);
  const railFrame = useRef<number | null>(null);
  const [railFades, setRailFades] = useState<RailOverflow>("none");
  // A press on a note's body or handle is owned by the hook; the input's blur
  // (which a press triggers) must not commit the note while that runs.
  const notePress = useRef(false);
  /** What the current press grabbed: the note's index and whether it was being typed. */
  const noteGrab = useRef<{ index: number | null; wasTyping: boolean } | null>(null);
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const imgRef = useRef<HTMLImageElement | null>(null);
  // The box drag reads the CURRENT typing (a ref), so the hook is not rebuilt per keystroke.
  const typingRef = useRef<NoteEdit | null>(null);
  typingRef.current = typing;
  // The hook's callbacks are built once: they read the selection through this.
  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selected;
  const historyRef = useRef<MarkHistory>(history);
  historyRef.current = history;
  const scaleRef = useRef(1);

  // The marks the parent gave us are the committed ones: adopt them when they
  // change from outside. Our own commit already set committed.current (and the
  // history with its past), so echoing it back must not wipe Undo.
  useEffect(() => {
    // The marks ARRAY is the identity that matters: a parent re-wraps the same
    // list in a new object, and that echo must not wipe the history.
    if (marks.marks === committed.current.marks) return;
    committed.current = marks;
    setHistory({ marks: [...marks.marks], past: [] });
  }, [marks]);

  // Stage size: ResizeObserver when present, a resize listener always
  // (rotation changes the stage too), both cleaned up.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // Coarse pointer: read once on the client (matchMedia is absent in SSR and in
  // some test DOMs, which is a fine pointer).
  useEffect(() => {
    setCoarse(typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
  }, []);

  // The docked bar follows the on-screen keyboard: its bottom is the keyboard
  // height (dockBottom covers visual-resize, layout-resize and no visualViewport).
  useEffect(() => {
    if (!typing || !coarse) return;
    const vv = window.visualViewport as (VisualViewport & { offsetTop?: number }) | null | undefined;
    const update = () => setDock(dockBottom(window.innerHeight, vv));
    update();
    vv?.addEventListener?.("resize", update);
    vv?.addEventListener?.("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener?.("resize", update);
      vv?.removeEventListener?.("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [typing !== null, coarse]);

  // T28: on mount, put keyboard focus inside the editor (its stage, which is
  // tabIndex=0 and owns the stage's key handling) so Tab/Shift+Tab starts from
  // the editor rather than BODY. A note's own focus below wins whenever a note
  // is being typed, so this must not steal focus from the note input.
  useEffect(() => {
    stageRef.current?.focus();
  }, []);

  // A new note's input is focused as soon as it exists - with the caret at the
  // END and nothing selected, so the next keys append (a double-click's word
  // selection would make them replace the text: real data loss).
  useEffect(() => {
    const el = inputRef.current;
    if (!typing || !el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange?.(end, end);
  }, [typing?.index, typing !== null]);

  // T29: a note finished from the keyboard (Enter, Esc, Done typing) removes
  // its input, which drops focus to BODY. Once it is gone, hand focus back to
  // the stage. A blur commit (a click elsewhere) is not flagged: that click
  // already put focus where the user wanted it.
  const stageAfterNote = useRef(false);
  const endNoteToStage = (keep: boolean) => {
    if (typing) stageAfterNote.current = true;
    return endNote(keep);
  };
  useEffect(() => {
    if (typing || !stageAfterNote.current) return;
    stageAfterNote.current = false;
    stageRef.current?.focus();
  }, [typing !== null]);

  // Fit-to-width at zoom 1 (the editor ignores the picker's zoom, §3b).
  const fit = stage.w > 0 && natural.w > 0 ? fitScale(natural.w, stage.w) : 0;
  const view: PreviewView = useMemo(
    () => ({ fit, zoom, scrollX: scroll.x, scrollY: scroll.y }),
    [fit, zoom, scroll.x, scroll.y],
  );
  const displayW = natural.w * fit * zoom;
  const displayH = natural.h * fit * zoom;
  // A shorter-than-stage image is centred vertically (§3b); a taller one scrolls.
  const overflowY = Math.max(0, displayH - stage.h);
  const overflowX = Math.max(0, displayW - stage.w);
  // Clamped on read too, so a stale or oversized scroll never pushes the image
  // past its edge (setScroll clamps on write, but zoom changes the overflow).
  const scrollY = Math.min(Math.max(0, scroll.y), overflowY);
  const scrollX = Math.min(Math.max(0, scroll.x), overflowX);
  const offsetY = overflowY > 0 ? -scrollY : (stage.h - displayH) / 2;
  const offsetX = -scrollX;
  const scale = fit * zoom;
  scaleRef.current = scale;
  const count = markCount({ marks: history.marks });

  // The textarea's own content height (it is the only DOM while typing),
  // read after every text or box change so its height can cover it. No layout
  // in jsdom: scrollHeight is 0 there, and the model's height alone applies.
  const [inputNeed, setInputNeed] = useState(0);
  useEffect(() => {
    const el = inputRef.current;
    setInputNeed(el && typing ? el.scrollHeight : 0);
  }, [typing?.text, typing?.w, typing?.s, typing !== null, scale]);

  // Keep the note at least 24px above the bar: scroll the input (and so the
  // stage) into view when the bar covers it.
  useEffect(() => {
    if (!typing || !coarse) return;
    const el = barRef.current;
    const stageRect = stageRef.current?.getBoundingClientRect();
    if (!el || !stageRect) return;
    // Both sides in STAGE coordinates (the bar is fixed to the viewport, so
    // its top is converted through the stage's own top) - and pan the stage by
    // setting its scroll, since scrollIntoView on a fixed bar does nothing.
    const noteScreenY = stageRect.top + offsetY + typing.y * scale;
    const gap = el.getBoundingClientRect().top - noteScreenY;
    if (gap >= 24) return;
    // A short image has no vertical overflow to pan: nothing can move, and the
    // bar would cover it anyway - accepted (the note is still placed correctly).
    if (overflowY <= 0) return;
    setScroll((sc) => ({ x: sc.x, y: Math.min(Math.max(0, sc.y + (24 - gap)), overflowY) }));
    // Depend on the note's position, not the object: a keystroke must not measure.
  }, [typing?.x, typing?.y, typing?.index, coarse, dock, offsetY, scale]);


  // The on-screen canvas is stage-sized x dpr (D16); it resizes with the stage.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || stage.w <= 0 || stage.h <= 0) return;
    canvas.width = Math.round(stage.w * dpr);
    canvas.height = Math.round(stage.h * dpr);
    canvas.style.width = `${stage.w}px`;
    canvas.style.height = `${stage.h}px`;
    draw();
  }, [stage.w, stage.h, dpr]);

  // Every mark change redraws all marks: halo first, then the colour (§3b).
  useEffect(draw, [history.marks, stage.w, stage.h, offsetX, offsetY, fit, zoom, typing?.index]);

  function draw() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stage.w, stage.h);
    if (scale <= 0) return;
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    // Notes are drawn HERE too, with the export's own paintNote - the
    // screen is the export scaled, never a DOM copy in image px (which clipped
    // at every zoom but the one it was made at). The note is painted in IMAGE
    // px with the stage scale applied as a transform: paintNote sets its font
    // and re-wraps with measureText, so handing it the stage scale would wrap
    // at the screen's font size and break the lines differently from the PNG.
    // The note being typed has no drawn copy: its DOM box is the only one (a
    // copy behind it showed through once the note lost its fill).
    for (const [i, m] of history.marks.entries()) {
      if (m.type === "text") {
        if (typing && typing.index === i) continue;
        ctx.save();
        ctx.scale(scale, scale);
        paintNote(ctx, m, 1);
        ctx.restore();
      } else paintMark(ctx, m, scale);
    }
    ctx.restore();
  }

  /** Draw the stroke or shape in progress on top of the committed marks (one frame). */
  const drawLive = () => {
    live.current.frame = null;
    const ctx = canvasRef.current?.getContext?.("2d");
    const pts = live.current.pts;
    const queued = live.current.queued;
    live.current.queued = [];
    if (!ctx || scale <= 0) return;
    for (const p of queued) pts.push(imagePoint(p.clientX, p.clientY));
    const shape = shapeDrag.current;
    if (shape) {
      if (shape.box.w < 1 && shape.box.h < 1) return;
      draw();
      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // The SAME painter the committed mark and the PNG use (D23).
      paintMark(ctx, { type: tool === "ellipse" ? "ellipse" : "rect", c: color, sw: strokeWidthFor(scale), ...shape.box }, scale);
      ctx.restore();
      return;
    }
    if (pts.length < 2) return;
    // C2: repaint the committed marks first, or the halo stacks on every frame.
    draw();
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const pass of strokePasses(strokeWidthFor(scale) * scale, color)) {
      ctx.beginPath();
      ctx.strokeStyle = pass.color;
      ctx.lineWidth = pass.width;
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x * scale, p.y * scale) : ctx.lineTo(p.x * scale, p.y * scale)));
      ctx.stroke();
    }
    ctx.restore();
  };

  /** One committed change: the history moves, and the parent hears the new list. */
  const commit = (h: MarkHistory) => {
    setHistory(h);
    const next: EditMarks = { marks: h.marks };
    committed.current = next;
    onMarksChange(next);
  };

  // ---- notes (§3c) --------------------------------------------------------

  /**
   * D23: the measure wrapLines uses - one offscreen 2D context with the note
   * font, the same font string flatten uses. D18: it measures in IMAGE px at
   * the note's OWN s, the unit the width it is compared to is in - never the
   * stage scale, which made a fit-scaled note's limit ~3x too wide and clipped it.
   */
  const measureNote = useMemo(() => {
    const ctx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    return (text: string, s: number) => {
      const font = NOTE_FONT * s;
      // The estimate when there is no measurable context (jsdom's stub, or SSR).
      if (!ctx || typeof ctx.measureText !== "function") return text.length * font * 0.62;
      ctx.font = `600 ${font}px ${NOTE_FAMILY}`;
      return ctx.measureText(text).width;
    };
  }, []);

  /** §4.1: the minimum box - 48 screen px wide, and tall enough for the text at width `w`. */
  const minFor = (t: string, s: number, w: number) => ({
    width: 48 / s / scale,
    height: Math.max(38 / s / scale, contentHeight(t, w, s, measureNote)),
  });

  /** D17: the default box at a point - 200 screen px wide, one line tall. */
  const defaultBox = (at: { x: number; y: number }, s: number) => {
    const min = minFor("", s, 200 / scale);
    const w = Math.min(Math.max(200 / scale, min.width), Math.max(min.width, natural.w - at.x));
    return { w, h: min.height };
  };

  /**
   * 7: the text as the textarea should show it - the same breaks the committed
   * lines use. wrapLines splits at spaces; a space added at each break makes the
   * textarea's own greedy wrap land on the same lines, so text neither hides
   * behind the box nor reflows when it commits. A long word is left whole: the
   * textarea breaks it at the edge (overflow-wrap), as wrapLines cuts it.
   */
  const shownNote = (t: string, w: number, s: number) => {
    const lines = wrapLines(t, noteInnerWidth(w, s), s, measureNote);
    if (lines.length === 0) return t;
    const joined = lines.join("");
    // Only safe when the wrap only added breaks (no characters were dropped).
    if (joined.replace(/ /g, "") !== t.replace(/ /g, "").replace(/\n/g, "")) return t;
    const out: string[] = [];
    let rest = t;
    for (const line of lines) {
      const body = line.replace(/ +$/, "");
      if (rest.startsWith(line)) {
        out.push(line);
        rest = rest.slice(line.length);
      } else if (rest.startsWith(body)) {
        out.push(body + " ");
        rest = rest.slice(body.length);
      } else {
        return t;
      }
    }
    return out.join("") + rest;
  };

  const beginNote = (at: { x: number; y: number }, index: number | null = null, box?: { x: number; y: number; w: number; h: number } | null) => {
    const existing = index === null ? null : history.marks[index];
    const base = existing && existing.type === "text" ? existing : null;
    const s = base ? base.s : noteSizeFor(scale);
    const start = box ?? (base ? noteBox(base) : null);
    const fallback = base ? { w: base.w, h: base.h } : defaultBox(at, s);
    const min = minFor(base?.t ?? "", s, start?.w ?? fallback.w);
    setTyping({
      text: base ? base.t : "",
      x: start ? start.x : at.x,
      y: start ? start.y : at.y,
      w: Math.max(start?.w ?? fallback.w, min.width),
      h: Math.max(start?.h ?? fallback.h, min.height),
      c: base ? base.c : color,
      s,
      index,
    });
    setSelected(index);
  };

  // ---- the note box: create, move and resize over the image (slice 3) ------
  // Every region below is in IMAGE px: the hook measures the painted image and
  // converts, so the editor does no coordinate maths of its own. Its geometry is
  // the image's own size (the stage shows the capture 1:1 in image px).
  const geometry = useMemo(() => ({ region: { x: 0, y: 0, width: natural.w, height: natural.h }, pixels: { w: natural.w, h: natural.h } }), [natural.w, natural.h]);

  /** A finished box drag: one history entry (D22), or the typing box moved to it. */
  const applyBox = (r: { x: number; y: number; width: number; height: number }) => {
    const box = { x: r.x, y: r.y, w: r.width, h: r.height };
    const grab = noteGrab.current;
    if (grab && grab.index !== null && !grab.wasTyping) {
      // A committed note was moved or resized: ONE history entry (D22), and it
      // stays committed - the press did not open the editor.
      const base = historyRef.current;
      const m = base.marks[grab.index];
      if (!m) return;
      // D18: a note's box never clips its text - a narrower box grows to fit it.
      const h = m.type === "text" ? Math.max(box.h, contentHeight(m.t, box.w, m.s, measureNote)) : box.h;
      const fitted = resizeMark(m, { ...box, h });
      const before = markBox(m);
      if (before.x === box.x && before.y === box.y && before.w === box.w && before.h === h) return;
      const marks = replaceMark(base.marks, grab.index, fitted);
      setHistory({ marks, past: [...base.past, base.marks] });
      setSelected(grab.index);
      const next: EditMarks = { marks };
      committed.current = next;
      onMarksChange(next);
      return;
    }
    const t = typingRef.current;
    if (t) {
      // A press that moved nothing (a click on the box) is not an edit.
      if (box.x === t.x && box.y === t.y && box.w === t.w && box.h === t.h) return;
      setTyping({ ...t, ...box, box: null });
      return;
    }
    // No note being typed: a created box starts a note (typing opens now, on the
    // release, so the drag itself only showed its frame).
    beginNote({ x: box.x, y: box.y }, null, box);
  };

  const boxDrag = useRegionDrag({
    geometry,
    // Text creates and edits a note; Select moves or resizes any mark.
    canSelect: (tool === "text" || tool === "select") && !saving && scale > 0,
    // A NOTE keeps its text minimum; any other mark may be as thin as a stroke
    // (a 0-height pen box must not be grown to a note's height on a move).
    minSize: () => {
      const t = typingRef.current;
      if (t) return minFor(t.text, t.s, t.w);
      const m = selectedRef.current !== null ? historyRef.current.marks[selectedRef.current] : null;
      if (m && m.type === "text") return minFor(m.t, m.s, m.w);
      return { width: 1, height: 1 };
    },
    onApply: applyBox,
    // A tap: the default box at that point, and typing opens.
    onTap: (at, grab) => {
      if (grab) {
        // A tap on a note (or a handle) selects it: the box is unchanged.
        const t = typingRef.current;
        if (t) return;
        const hit = noteAt(historyRef.current.marks, at, scale);
        if (hit) {
          const i = historyRef.current.marks.indexOf(hit);
          // Touch: a tap selects, a second tap on the selected note edits it
          // (no double-tap: the second tap is just a tap on a selected note).
          if (coarse && selectedRef.current === i && !typingRef.current) beginNote({ x: hit.x, y: hit.y }, i);
          else setSelected(i);
        }
        return;
      }
      // A tap where a note is commits nothing new: it is selected instead.
      if (noteAt(historyRef.current.marks, at, scale)) return;
      if (typingRef.current) return;
      beginNote(at);
    },
    labels: { cancelled: "Note selection cancelled." },
    // The stage places the image itself (offset + display size), so the box maths
    // needs no layout read of the img.
    measureImage: () => {
      const r = stageRef.current?.getBoundingClientRect();
      if (!r) return null;
      return { left: r.left + offsetX, top: r.top + offsetY, width: displayW, height: displayH };
    },
  });

  /**
   * A press inside the box being typed, on a note's handle or on its body: the
   * hook owns the move/resize (D20) - it works from the box at the press and
   * applies the delta once, so the moves do not compound. The result lands in
   * onApply (a box update while typing: one history entry at the end, D22).
   */
  const grabNote = (e: React.PointerEvent, handle: Handle | "move", index = selected) => {
    const t = typingRef.current;
    const from = t
      ? { x: t.x, y: t.y, width: t.w, height: t.h }
      : (() => {
          const m = index !== null ? historyRef.current.marks[index] : null;
          if (!m) return null;
          const b = markBox(m);
          return { x: b.x, y: b.y, width: b.w, height: b.h };
        })();
    if (!from) return;
    noteGrab.current = { index: t ? t.index : index, wasTyping: !!t };
    notePress.current = true;
    // The moves and the release must reach the stage even when the pointer
    // leaves the handle or the note: capture on the element that was pressed.
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {}
    boxDrag.onPointerDown(e, imgRef.current, { from, handle });
  };

  /**
   * Finish typing: Enter, a click elsewhere or a blur. Esc calls this with false.
   * Returns the history after the commit: a caller that goes on in the same
   * handler (Done, Undo) must use it, since `history` is this render's value.
   */
  const endNote = (keep: boolean): MarkHistory => {
    const t = typing;
    if (!t) return history;
    setTyping(null);
    if (!keep) {
      // Esc cancels: an existing note keeps its old text (the mark was never
      // removed), an empty new note is simply dropped.
      if (t.index !== null) setSelected(t.index);
      return history;
    }
    const text = t.text.trim();
    if (!text) return history;
    // D18: the box never clips the text: its height is at least the wrapped height.
    const h = Math.max(t.h, contentHeight(text, t.w, t.s, measureNote));
    const note: TextMark = { type: "text", c: t.c, x: t.x, y: t.y, w: t.w, h, s: t.s, t: text };
    const next =
      t.index === null
        ? pushMarks(history, [...history.marks, note])
        : pushMarks(history, replaceMark(history.marks, t.index, note));
    commit(next);
    setSelected(t.index ?? history.marks.length);
    return next;
  };

  /** Pick a tool: committing the note being typed first, and dropping the selection for a non-select tool. */
  const pickTool = (id: Tool) => {
    if (typing) endNote(true);
    setTool(id);
    if (id !== "select") setSelected(null);
  };

  const deleteSelected = () => {
    if (selected === null) return;
    commit(pushMarks(history, removeMark(history.marks, selected)));
    setSelected(null);
  };

  const recolourSelected = (c: string) => {
    setColor(c);
    if (selected === null) return;
    const m = history.marks[selected];
    if (!m || m.c === c) return;
    commit(pushMarks(history, replaceMark(history.marks, selected, { ...m, c })));
  };

  // ---- view --------------------------------------------------------------

  const zoomTo = (next: number, vx: number, vy: number) => {
    // The editor's range is 1x (= fit) to 8x (§3b, D13): never below fit.
    const clamp = (z: number) => Math.min(ZOOM_MAX, Math.max(1, clampZoom(z)));
    const z = clamp(next);
    // E1: anchor from the CLAMPED scroll, and clamp the result against the
    // overflow at the NEW zoom, so the image never jumps or shows empty space.
    const v = zoomAt({ fit, zoom, scrollX: scrollX, scrollY: scrollY }, z, vx, vy);
    const k = clamp(v.zoom) / zoom;
    setZoom(clamp(v.zoom));
    setScroll({
      x: Math.min(Math.max(0, v.scrollX), Math.max(0, displayW * k - stage.w)),
      y: Math.min(Math.max(0, v.scrollY), Math.max(0, displayH * k - stage.h)),
    });
  };

  const undo = () => {
    const current = endNote(true);
    if (!canUndo(current)) return;
    commit(undoMarks(current));
    setSelected(null);
  };

  const clearAll = () => {
    if (!history.marks.length) return;
    commit(clearMarks(history));
    setSelected(null);
  };

  const resetView = () => {
    setZoom(1);
    setScroll({ x: 0, y: 0 });
  };

  // ---- saving (§3f) ------------------------------------------------------

  /** Drop the flight in progress: abort the fetch, and cancel the id server-side. */
  const abortFlight = () => {
    const f = flight.current;
    if (!f) return;
    flight.current = null;
    f.controller.abort();
    if (mounted.current) setSaving(false);
    // The same keepalive cancel as §1b.1: a file that still landed is removed.
    contextImageApi.cancel(f.id);
  };

  // Close/unmount or a tab switch during Saving is E5: abort and cancel, no confirm.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropFrame(live.current.frame);
      dropFrame(panFrame.current);
      abortFlight();
    };
  }, []);

  /** The flattened image as a blob at the export size, or null when there is no 2d canvas. */
  const flatten = async (marks: readonly Mark[]): Promise<HTMLCanvasElement | null> => {
    // window.Image, never the bare Image: under bun test only window has it.
    const img = new window.Image();
    const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = original.url;
    });
    const w = Math.round((natural.w || loaded?.naturalWidth || 0) * exportScale);
    const h = Math.round((natural.h || loaded?.naturalHeight || 0) * exportScale);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, w);
    canvas.height = Math.max(1, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (loaded) ctx.drawImage(loaded, 0, 0, canvas.width, canvas.height);
    const s = exportScale;
    // D23: the SAME painters as the screen - a note is the export code at the
    // export scale, so the screen is the export scaled and the two never drift.
    // A note is painted in image px with the export scale as a transform, for
    // the same reason as on screen: its wrap must not depend on the scale.
    for (const m of drawingList(marks)) {
      if (m.type === "text") {
        ctx.save();
        ctx.scale(s, s);
        paintNote(ctx, m, 1);
        ctx.restore();
      } else paintMark(ctx, m, s);
    }
    return canvas;
  };

  const encode = (canvas: HTMLCanvasElement, format: "png" | "jpeg", quality?: number): Promise<Blob | null> =>
    new Promise((resolve) => {
      const done = (b: Blob | null) => resolve(b);
      if (typeof canvas.toBlob === "function") canvas.toBlob(done, `image/${format}`, quality);
      else if (typeof canvas.toDataURL === "function") {
        const url = canvas.toDataURL(`image/${format}`, quality);
        const comma = url.indexOf(",");
        if (comma < 0) return done(null);
        const bin = atob(url.slice(comma + 1));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        done(new Blob([bytes], { type: `image/${format}` }));
      } else done(null);
    });

  const tooLarge = "The edited capture is too large to save (over 10 MB). Cancel to use the original.";
  const saveFailed = "Couldn't save the edited capture. Try again, or Cancel to use the original.";

  const fail = (message: string) => {
    setSaveError(message);
    shout?.(message);
  };

  /** Done (§3f): no marks leaves at once; with marks, flatten, plan the encode, upload. */
  const save = async () => {
    setSaveError(null);
    const { marks } = endNote(true);
    if (markCount({ marks }) === 0) {
      announce?.("No changes; the original capture is kept.");
      onDone({ path: original.path, url: original.url, marker: original.marker, marks: { marks }, unchanged: true });
      return;
    }
    const f = { controller: new AbortController(), id: newContextId() };
    flight.current = f;
    setSaving(true);
    const { signal } = f.controller;
    try {
      const canvas = await flatten(marks);
      if (!canvas) throw new Error("no 2d canvas");
      if (signal.aborted) return;
      let blob = await encode(canvas, "png");
      let step: ExportStep = { format: "png" };
      const plan = exportPlan(original, blob?.size ?? Number.POSITIVE_INFINITY);
      for (const next of plan) {
        if (next.format === "fail") break;
        step = next;
        if (next.format === "jpeg") blob = await encode(canvas, "jpeg", next.quality / 100);
        if (blob && blob.size <= MAX_UPLOAD_BYTES) break;
        blob = null;
      }
      if (signal.aborted) return;
      if (!blob) {
        fail(plan.some((p) => p.format === "fail") ? tooLarge : saveFailed);
        return;
      }
      const jpeg = step.format === "jpeg";
      const path = await contextImageApi.upload(new File([blob], `ctx-${f.id}.${jpeg ? "jpg" : "png"}`, { type: jpeg ? "image/jpeg" : "image/png" }), f.id, signal);
      if (signal.aborted) return;
      const url = `/my/api/upload-list/${path.split("/").pop() ?? ""}`;
      const caption = scaledCaption(exportScale, jpeg) ?? undefined;
      announce?.("Edits saved to the capture.");
      onDone({ path, url, marker: `[image: ${path}]`, marks: { marks }, caption });
    } catch (err) {
      // An abort is the user's own cancel: silent, and the cancel already went out.
      if (isAbortError(err) || signal.aborted) return;
      // A real failure can still have written the file: drop it, like the picker does.
      contextImageApi.cancel(f.id);
      fail(saveFailed);
    } finally {
      if (flight.current === f) {
        flight.current = null;
        if (mounted.current) setSaving(false);
      }
    }
  };

  /** Cancel (§3g): no marks leaves at once; with marks an inline confirm, never confirm(). */
  const requestCancel = () => {
    // Cancel during Saving drops the save first (E5: no upload outlives the editor).
    abortFlight();
    if (typing) {
      endNote(false);
      return;
    }
    if (!count) {
      onCancel();
      return;
    }
    setConfirmDiscard(true);
  };
  // The picker's backdrop and X go through this while the editor is open.
  if (cancelRef) cancelRef.current = requestCancel;

  // Keep editing takes focus when the confirm appears (§3g).
  useEffect(() => {
    if (confirmDiscard) keepRef.current?.focus();
  }, [confirmDiscard]);

  // ---- the sheet's rail (§3h.1, rail rules §3g of the picker spec) --------

  /** The rail's edge fades: only when it actually overflows, measured on it. */
  const measureRail = () => {
    const el = railRef.current;
    if (!el) return;
    setRailFades(railOverflow(el.scrollWidth, el.clientWidth, el.scrollLeft));
  };

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    measureRail();
    const onScroll = () => {
      if (railFrame.current !== null) return;
      railFrame.current = requestAnimationFrame(() => {
        railFrame.current = null;
        measureRail();
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measureRail) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (railFrame.current !== null) {
        cancelAnimationFrame(railFrame.current);
        railFrame.current = null;
      }
    };
    // The rail is only in the sheet layout, and its content changes with the marks.
  }, [desktop, count]);

  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      // Trackpad pinch arrives as ctrl+wheel: zoom around the cursor (the stage
      // centre when the event carries no coordinates).
      e.preventDefault();
      const r = stageRef.current?.getBoundingClientRect();
      const at = (v: number, start: number | undefined, size: number | undefined) =>
        Number.isFinite(v) ? v - (start ?? 0) : (size ?? 0) / 2;
      zoomTo(zoom * wheelZoomFactor(e.deltaY), at(e.clientX, r?.left, r?.width), at(e.clientY, r?.top, r?.height));
      return;
    }
    // Plain wheel pans, clamped to the image's overflow.
    setScroll((s) => ({
      x: Math.min(Math.max(0, s.x + e.deltaX), overflowX),
      y: Math.min(Math.max(0, s.y + e.deltaY), overflowY),
    }));
  };

  /** A client point in image px: the inverse of the stage's fit/zoom offset (D6). */
  const imagePoint = (clientX: number, clientY: number) => {
    const r = stageRef.current?.getBoundingClientRect();
    if (!r || scale <= 0) return { x: 0, y: 0 };
    return { x: (clientX - r.left - offsetX) / scale, y: (clientY - r.top - offsetY) / scale };
  };

  // ---- pointer -----------------------------------------------------------

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    // A press inside the note input places the caret: the stage must not take
    // focus (the input's blur would commit the note mid-typing).
    if ((e.target as HTMLElement | null)?.closest?.("[data-note-input]")) return;
    // The note's Edit text / Delete pill sits inside the stage: its press must
    // not reach the stage, or the hit test (no mark under the pill) deselects
    // the note, the pill unmounts, and its click never fires.
    if ((e.target as HTMLElement | null)?.closest?.("[data-note-toolbar]")) return;
    const p = imagePoint(e.clientX, e.clientY);
    // A handle of the box being typed (or of the selected note) resizes it; the
    // stage keeps no focus for that press, so the input is not blurred away.
    // closest, not the target itself: the visible dot sits inside the hit
    // span, so a press on the dot's centre has the dot as its target.
    const handle = ((e.target as HTMLElement | null)?.closest?.("[data-region-handle]")?.getAttribute("data-region-handle") ?? null) as Handle | null;
    if (handle && (typing || selected !== null)) {
      grabNote(e, handle);
      return;
    }
    if (tool === "select" && !typingRef.current) {
      const i = hitMark(historyRef.current.marks, p, scale, e.pointerType === "touch" ? 22 : 8);
      setSelected(i === -1 ? null : i);
      // The same grab path as a note's body: a drag moves it, a click selects.
      // The index is passed, not read from `selected`: the state has not
      // re-rendered yet, so it is still the old value in this handler.
      if (i !== -1) grabNote(e, "move", i);
      return;
    }
    // A press on the note being typed keeps the caret in the input: its draft
    // box is the live one, and moving the committed copy under it would write
    // the old x/y back on commit. (No stage focus either: that would blur the
    // input and commit the note.)
    const t0 = typingRef.current;
    if (t0) {
      const b = t0.box ?? t0;
      if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) {
        // Inside the note: a press on the textarea places the caret natively;
        // a press on its padding or frame places it where it was pressed.
        const el = inputRef.current;
        if (el && e.target !== el) {
          const at = caretOffsetAt(t0.text, b, t0.s, p, measureNote);
          el.focus();
          el.setSelectionRange?.(at, at);
        }
        return;
      }
    }
    stageRef.current?.focus?.();
    // Notes are hit-tested before the tool, with either tool active (§3c). The
    // note being typed is skipped: it has no drawn copy, and a press must not
    // start a move of it under the draft.
    // Only the Text tool is note-first - Select owns select/move, and a
    // drawing tool draws over anything (Preview's behaviour).
    const hit = tool === "text" ? noteAt(t0?.index == null ? history.marks : history.marks.filter((_, i) => i !== t0.index), p, scale) : null;
    if (hit) {
      const index = history.marks.indexOf(hit);
      setSelected(index);
      // A press elsewhere commits the note being typed.
      if (typing && typing.index !== index) endNote(true);
      // D22: a click on a note SELECTS it; a drag moves it; a double-click edits
      // it (onDoubleClick). The move goes through the hook's grab path (D20):
      // the release applies it as one history entry, or drops it for a click.
      grabNote(e, "move");
      return;
    }
    if (tool === "text") {
      // Empty stage with the Text tool: a press commits the note being typed;
      // otherwise the hook starts a box - a drag draws it live, and typing opens
      // on release (onApply for the dragged box, onTap for the default one).
      if (typing) {
        endNote(true);
        setSelected(null);
        return;
      }
      setSelected(null);
      boxDrag.onPointerDown(e, imgRef.current);
      return;
    }
    // Empty stage: a click commits the note being typed and deselects.
    if (typing) endNote(true);
    setSelected(null);
    const pt = { x: e.clientX, y: e.clientY };
    if (tool === "rect" || tool === "ellipse") {
      const at = imagePoint(pt.x, pt.y);
      shapeDrag.current = { from: at, box: { x: Math.round(at.x), y: Math.round(at.y), w: 0, h: 0 }, square: e.shiftKey };
    }
    gesture.current = gestureDown(gesture.current, { pointerId: e.pointerId, pointerType: e.pointerType, ...pt }, tool);
    // Capture only a drawing pointer: a second one must stay free for pan/zoom.
    if (gesture.current.mode === "pending" && gesture.current.ids[0] === e.pointerId) {
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {}
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    boxDrag.onPointerMove(e);
    const before = gesture.current;
    gesture.current = gestureMove(before, { pointerId: e.pointerId, pointerType: e.pointerType, x: e.clientX, y: e.clientY });
    if (gesture.current.mode === "stroke" && before.mode !== "pan") {
      // Live: queue the points (coalesced when the browser has them) and draw
      // once per frame. No React state, so the marks are not redrawn per move.
      const raw = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [];
      const events = raw.length ? raw : [{ clientX: e.clientX, clientY: e.clientY }];
      if (!live.current.pts.length) live.current.pts = before.start ? [imagePoint(before.start.x, before.start.y)] : [];
      for (const ev of events) live.current.queued.push({ clientX: ev.clientX, clientY: ev.clientY });
      if (live.current.frame === null) live.current.frame = nextFrame(drawLive);
    }
    if (shapeDrag.current && gesture.current.mode === "stroke") {
      const shape = shapeDrag.current;
      shape.square = e.shiftKey;
      shape.box = shapeBox(shape.from, imagePoint(e.clientX, e.clientY), shape.square);
      if (live.current.frame === null) live.current.frame = nextFrame(drawLive);
    } else if (gesture.current.mode === "pan") {
      // Pan by the pointer's travel: accumulate, then one clamped update per frame.
      panPending.current.dx += e.clientX - (before.last?.x ?? e.clientX);
      panPending.current.dy += e.clientY - (before.last?.y ?? e.clientY);
      if (panFrame.current === null) {
        panFrame.current = nextFrame(() => {
          panFrame.current = null;
          const { dx, dy } = panPending.current;
          panPending.current = { dx: 0, dy: 0 };
          setScroll((s) => ({
            x: Math.min(Math.max(0, s.x - dx), overflowX),
            y: Math.min(Math.max(0, s.y - dy), overflowY),
          }));
        });
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    boxDrag.onPointerUp(e);
    notePress.current = false;
    noteGrab.current = null;
    const { gesture: next, result } = gestureUp(gesture.current, { pointerId: e.pointerId, pointerType: e.pointerType, x: e.clientX, y: e.clientY });
    gesture.current = next;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {}
    dropFrame(live.current.frame);
    // C2: the live buffer holds the coalesced points; gesture pts may be fewer.
    const livePts = live.current.pts;
    const hadQueued = live.current.queued.length > 0;
    live.current = { pts: [], frame: null, queued: [] };
    if (result.kind !== "stroke") {
      // C1: no stroke: clear the live pixels so no ghost stroke stays behind.
      if (hadQueued) draw();
      return;
    }
    const shape = shapeDrag.current;
    shapeDrag.current = null;
    if (shape) {
      // A click without a drag makes nothing; a dragged box is one mark.
      if (shape.box.w >= 1 && shape.box.h >= 1) {
        commit(pushMarks(history, [...history.marks, { type: tool === "ellipse" ? "ellipse" : "rect", c: color, sw: strokeWidthFor(scale), ...shape.box }]));
      } else draw();
      return;
    }
    const pts = livePts.length >= 2 ? livePts : result.pts.map((p) => imagePoint(p.x, p.y));
    if (pts.length < 2) {
      draw();
      return;
    }
    // D6: 4px is the screen width at creation, so the stored width is in image px.
    const stroke: PenMark = { type: "pen", c: color, w: strokeWidthFor(scale), pts };
    commit(pushMarks(history, [...history.marks, stroke]));
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    boxDrag.onPointerCancel();
    shapeDrag.current = null;
    dropFrame(live.current.frame);
    // C1: repaint so the half-drawn stroke's pixels are gone.
    if (live.current.pts.length || live.current.queued.length) draw();
    live.current = { pts: [], frame: null, queued: [] };
    notePress.current = false;
    noteGrab.current = null;
    gesture.current = gestureCancel(gesture.current);
  };

  /**
   * Keys on the stage: while a note is being typed, the arrows nudge its box by
   * 10 SCREEN px (Shift resizes from the bottom-right, never below the minimum)
   * and Esc drops the note without closing the editor. A key typed in the note
   * input itself bubbles here too, so it is ignored: the caret owns it there.
   * Otherwise the hook's region keys (Enter, arrows, Esc) apply.
   */
  const onStageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const t = typingRef.current;
    const inInput = (e.target as HTMLElement | null)?.tagName === "TEXTAREA" || (e.target as HTMLElement | null)?.tagName === "INPUT";
    if (t && e.key === "Escape") {
      e.preventDefault();
      endNote(false);
      setSelected(null);
      return;
    }
    // The caret owns every key typed in the note input: the hook preventDefaults
    // the arrows and Space, which would freeze the caret.
    if (inInput) return;
    if (t && e.key.startsWith("Arrow")) {
      e.preventDefault();
      const step = 10 / scale;
      const dx = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
      const dy = e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0;
      if (e.shiftKey) {
        const min = minFor(t.text, t.s, t.w + dx);
        setTyping({ ...t, w: Math.max(min.width, t.w + dx), h: Math.max(min.height, t.h + dy) });
      } else {
        setTyping({ ...t, x: Math.min(Math.max(0, t.x + dx), Math.max(0, natural.w - t.w)), y: Math.min(Math.max(0, t.y + dy), Math.max(0, natural.h - t.h)) });
      }
      return;
    }
    boxDrag.onKeyDown(e);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const p = imagePoint(e.clientX, e.clientY);
    const hit = noteAt(history.marks, p, scale);
    if (!hit) return;
    beginNote(p, history.marks.indexOf(hit));
  };

  // Keys are bound on the document (the toolbar buttons are focusable, so the
  // stage would not always hold focus), except while a note input is focused:
  // its own handlers own typing, Esc and Enter there.
  const keyRef = useRef({ requestCancel, save, zoomTo, resetView, undo, setTool, deleteSelected, stage, zoom, typing, selected });
  keyRef.current = { requestCancel, save, zoomTo, resetView, undo, setTool, deleteSelected, stage, zoom, typing, selected };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const k = keyRef.current;
      if (k.typing) return;
      const target = event.target as HTMLElement | null;
      const inInput = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (inInput) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (k.selected !== null) setSelected(null);
        else k.requestCancel();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void k.save();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        k.zoomTo(zoomStep(k.zoom, 1), k.stage.w / 2, k.stage.h / 2);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        k.zoomTo(zoomStep(k.zoom, -1), k.stage.w / 2, k.stage.h / 2);
      } else if (event.key === "0") {
        event.preventDefault();
        k.resetView();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        k.undo();
      } else if ((event.key === "Delete" || event.key === "Backspace") && k.selected !== null) {
        event.preventDefault();
        k.deleteSelected();
      } else if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        const bare = event.key.toLowerCase();
        const picked = TOOLS.find((t) => t.key.toLowerCase() === bare);
        if (picked) k.setTool(picked.id);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // ---- render ------------------------------------------------------------

  const swatch = (c: string, name: string, i: number, touch: boolean) => {
    const on = c === color;
    return (
      <button
        key={c}
        type="button"
        role="radio"
        aria-checked={on}
        aria-label={name}
        title={name}
        data-swatch={i}
        onClick={() => recolourSelected(c)}
        disabled={saving}
        // §3h.1: a 44x44 target around the 28px dot where fingers tap; a mouse keeps the bare dot.
        className={(touch ? "flex min-h-11 min-w-11 items-center justify-center " : "") + "shrink-0 cursor-pointer disabled:cursor-not-allowed"}
      >
        <span
          aria-hidden="true"
          // Every dot has a ring (white is invisible on a white toolbar without one);
          // the selected dot's ring is the strong one.
          className={
            "block h-6 w-6 rounded-full " +
            (on ? "ring-2 ring-text-primary" : c === "#ffffff" ? "ring-1 ring-border" : "ring-1 ring-transparent")
          }
          style={{ background: c }}
        />
      </button>
    );
  };

  // The note overlay: the selected note's frame and pill, and the input.
  const selMark = selected !== null ? history.marks[selected] : null;
  const selBox = selMark ? markBox(selMark) : null;
  /**
   * #2: the note pill's place, in stage px. It stays inside the VISIBLE area:
   * above the note, else below it, then clamped left/right (and top/bottom) with
   * an 8px margin. It depends on the note, the zoom and the stage's size, so it
   * is recomputed on resize and re-measures itself when its width changes.
   */
  const pillRef = useRef<HTMLDivElement | null>(null);
  const [pillSize, setPillSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = pillRef.current;
    if (!el) return;
    const next = { w: el.offsetWidth, h: el.offsetHeight };
    if (next.w !== pillSize.w || next.h !== pillSize.h) setPillSize(next);
  }, [selected, scale, stage.w, stage.h, pillSize.w, pillSize.h]);
  const pillPos = (() => {
    if (!selBox) return { left: 0, top: 0 };
    const margin = 8;
    const vw = stage.w || 0;
    const vh = stage.h || 0;
    const w = pillSize.w;
    const h = pillSize.h || 44;
    const noteLeft = offsetX + selBox.x * scale;
    const noteTop = offsetY + selBox.y * scale;
    const noteBottom = offsetY + (selBox.y + selBox.h) * scale;
    // Above the note if it fits, else below, else pinned to the top.
    let top = noteTop - h - 8 >= margin ? noteTop - h - 8 : noteBottom + 4 + h <= vh - margin ? noteBottom + 4 : margin;
    top = Math.max(margin, Math.min(top, vh - h - margin));
    const left = Math.max(margin, Math.min(noteLeft, vw - w - margin));
    return { left, top };
  })();
  /**
   * The box the frame wraps: the note being typed, else the selected one, else
   * the box being dragged (the hook's draft, in image px) - so a new note's
   * frame follows the drag instead of snapping at release.
   */
  const draftBox = boxDrag.draft ? { x: boxDrag.draft.x, y: boxDrag.draft.y, w: boxDrag.draft.width, h: boxDrag.draft.height } : null;
  const frameBox = typing
    ? { x: typing.x, y: typing.y, w: typing.w, h: typing.h }
    : (notePress.current && draftBox) || selBox || draftBox;
  const noteButton = "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface px-3 text-sm text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";

  return (
    // §3h: the editor fills the picker's body while it is open, so the stage
    // gets a real height instead of collapsing to its padding. The stage keeps
    // at least 60% of the editor on desktop and 448px on a 375x667 phone.
    <div className="flex min-h-0 flex-1 flex-col" data-capture-editor="">
      {desktop ? (
      <div role="toolbar" aria-label="Edit capture" aria-disabled={saving || undefined} className="flex items-center gap-1 border-b border-border bg-surface px-3 py-2">
        {/* Tools, in the centre. The row is three equal parts so they stay centred. */}
        <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
          {TOOLS.map((t) => (
            <button key={t.id} type="button" className={ICON} aria-pressed={tool === t.id} aria-label={t.label} title={`${t.label} (${t.key})`} onClick={() => pickTool(t.id)} disabled={saving} data-tool={t.id}>
              <ToolIcon id={t.id} />
            </button>
          ))}
        </div>
        <div className="flex flex-1 items-center justify-center gap-1">
          {/* The four colour dots, inline (D19: no size control, OQ-T2). */}
          <div role="radiogroup" aria-label="Color" className="flex items-center gap-1">
            {COLORS.map((c, i) => swatch(c, COLOR_NAMES[i]!, i, false))}
          </div>
        </div>
        <div className="flex flex-1 items-center justify-end gap-1">
          {/* D13: the readout is "Fit" at fit (1x) and a percentage above it; it
              is also the Fit reset, so the one hook stays on it. */}
          {/* Duet's order: − Fit + | Undo Clear | Cancel Done. */}
          <button type="button" className={ICON} aria-label="Zoom out" title="Zoom out" onClick={() => zoomTo(zoomStep(zoom, -1), 0.5, 0.5)} disabled={saving || zoom <= 1} data-editor-zoom-out="">
            <CaptureIcon name="zoomOut" />
          </button>
          <button type="button" className={ICON + " min-w-[4.5ch] tabular-nums"} aria-label="Fit to width" title="Fit to width" onClick={resetView} data-editor-fit="">
            <span className="inline-block min-w-[44px] whitespace-nowrap text-center tabular-nums" data-editor-zoom="">{zoom === 1 ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
          </button>
          <button type="button" className={ICON} aria-label="Zoom in" title="Zoom in" onClick={() => zoomTo(zoomStep(zoom, 1), 0.5, 0.5)} disabled={saving || zoom >= ZOOM_MAX} data-editor-zoom-in="">
            <CaptureIcon name="zoomIn" />
          </button>
          <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-border" />
          <button type="button" className={ICON} aria-label="Undo" title="Undo (⌘Z)" onClick={undo} disabled={saving || !canUndo(history)} data-editor-undo="">
            <CaptureIcon name="undo" />
          </button>
          <button type="button" className={ICON} aria-label="Clear all" title="Clear all marks (Undo brings them back)" onClick={clearAll} disabled={saving || count === 0} data-editor-clear="">
            <CaptureIcon name="clear" />
          </button>
          <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-border" />
          {/* E5: Cancel stays live while saving - it aborts the upload first. */}
          <button type="button" className={ICON + " whitespace-nowrap px-3"} aria-label="Cancel" title="Cancel" onClick={requestCancel} data-editor-cancel="">
            Cancel
          </button>
          <button
            type="button"
            className={BTN_FILLED}
            onClick={save}
            disabled={saving}
            aria-busy={saving || undefined}
            data-editor-done=""
          >
            {saving ? "Saving..." : "Done"}
          </button>
        </div>
        {/* For readers of the toolbar; the visible count is the stage's status line. */}
        <span className="sr-only">
          {count === 0 ? "No marks yet" : count === 1 ? "1 mark" : `${count} marks`}
        </span>
      </div>
      ) : (
      // §3h.1: the sheet header - Cancel, the count (no title: the dialog has one). The tab row is the picker's own.
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-surface px-2" data-editor-header="">
        <button type="button" className={BTN + " min-h-11 w-[72px] justify-center"} onClick={requestCancel} disabled={saving} data-editor-cancel="">
          Cancel
        </button>
        {/* No title: the Capture dialog already has one (the count takes the space). */}
        <span className="min-w-0 flex-1 text-right text-xs text-text-muted" data-editor-count="">
          {count === 0 ? "No marks yet" : count === 1 ? "1 mark" : `${count} marks`}
        </span>
      </div>
      )}
      <div
        ref={stageRef}
        className="relative flex-auto touch-none select-none overflow-hidden bg-paper p-4 min-w-0 min-h-0"
        style={{
          touchAction: "none",
          cursor: tool === "text" ? "text" : "crosshair",
          // A floor, never a minimum that beats the space: 60% of the editor on
          // desktop, and on the sheet a measured 448px but never more than half
          // the viewport - both capped at 100% so on a short window the stage
          // shrinks to leave the 28px status row its room instead of overlapping.
          minHeight: desktop ? "min(60%, 100%)" : "min(448px, 50dvh, 100%)",
        }}
        tabIndex={0}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={onStageKeyDown}
        onDoubleClick={onDoubleClick}
        data-editor-stage=""
      >
        {original.url && (
          <img
            ref={imgRef}
            src={original.url}
            alt="Captured image being edited"
            draggable={false}
            className="pointer-events-none absolute max-w-none rounded-sm shadow-[0_8px_28px_rgba(0,0,0,0.35)]"
            style={{ width: displayW || undefined, height: displayH || undefined, left: offsetX, top: offsetY }}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth && img.naturalHeight) setNatural({ w: img.naturalWidth, h: img.naturalHeight });
            }}
          />
        )}
        <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute left-0 top-0" data-editor-canvas="" />
        {/* Committed notes are NOT DOM here - the marks canvas draws them
            with the export's own paintNote (the screen is the export scaled).
            Only the note being typed is DOM: the textarea on a fine pointer,
            the live copy below on touch. */}
        {typing && coarse && (
          <div
            data-note={typing.index ?? history.marks.length}
            data-note-live=""
            className="pointer-events-none absolute font-semibold"
            style={{
              left: offsetX + (typing.box ?? typing).x * scale,
              top: offsetY + (typing.box ?? typing).y * scale,
              width: (typing.box ?? typing).w * scale,
              height: (typing.box ?? typing).h * scale,
              boxSizing: "border-box",
              overflow: "hidden",
              // B1: the note's own size, so it stays 16 CSS px at any fit.
              fontSize: NOTE_FONT * typing.s * scale,
                fontFamily: NOTE_FAMILY,
              lineHeight: NOTE_LINE,
              color: typing.c,
              background: noteStyle(1, typing.c).background,
              // No halo while typing: it is for text over the image, and here
              // the box's own fill is behind the text - the halo drew only a faint
              // copy of each glyph a few px off (most visible on a phone).
              padding: NOTE_PAD * typing.s * scale,
              borderRadius: NOTE_RADIUS * typing.s * scale,
              outlineOffset: 2,
            }}
          >
            {/* The text wraps live in the box (the bar owns the typing on touch). */}
            {wrapLines(typing.text, noteInnerWidth(typing.w, typing.s), typing.s, measureNote).map((line, j) => (
              <div key={j} className="whitespace-pre">
                {line || " "}
              </div>
            ))}
            <span aria-hidden="true" data-note-caret="" style={{ borderLeft: `2px solid ${typing.c}`, marginLeft: 1 }} />
          </div>
        )}
        {typing && !coarse && (
          <textarea
            id="capture-note"
            ref={inputRef as unknown as React.RefObject<HTMLTextAreaElement>}
            value={shownNote(typing.text, (typing.box ?? typing).w, typing.s)}
            placeholder="Type a note"
            aria-label="Note text"
            data-note-input=""
            onInput={(e) => {
              const text = e.currentTarget.value;
              setTyping((t) => (t ? { ...t, text } : t));
            }}
            onKeyDown={(e) => {
              // Shift+Enter is a newline in the note; plain Enter commits it.
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                endNoteToStage(true);
              } else if (e.key === "Escape") {
                // Remove the note being typed, and keep the Esc from reaching Cancel.
                e.preventDefault();
                e.stopPropagation();
                endNoteToStage(false);
                setSelected(null);
              }
            }}
            // A click elsewhere commits (React delegates blur as focusout) - but a
            // press on a handle or the note body is a drag, not leaving the note:
            // the press's focus change fires the blur before the drag registers,
            // so the commit is deferred to after the press has been read.
            onBlur={() => {
              setTimeout(() => {
                if (notePress.current) return;
                endNote(true);
              }, 0);
            }}
            // 7: soft wrap, then the same wrapLines as the committed lines, so
            // text never hides behind the box or reflows when it commits.
            wrap="soft"
            className="absolute resize-none font-semibold outline-none select-text"
            style={{
              left: offsetX + (typing.box ?? typing).x * scale,
              top: offsetY + (typing.box ?? typing).y * scale,
              width: (typing.box ?? typing).w * scale,
              // D18: the height follows the content, never below it - the
              // model's wrapped height, and at least what the textarea itself
              // needs to scroll nothing (its scrollHeight, in screen px). The
              // textarea is the ONLY DOM while typing: it is not drawn on the
              // marks canvas (a copy behind it would show the old box and text).
              height: Math.max(
                Math.max((typing.box ?? typing).h, contentHeight(typing.text, (typing.box ?? typing).w, typing.s, measureNote)) * scale,
                inputNeed,
              ),
              boxSizing: "border-box",
              overflow: "hidden",
              overflowWrap: "break-word",
              fontSize: NOTE_FONT * typing.s * scale,
                fontFamily: NOTE_FAMILY,
              lineHeight: NOTE_LINE,
              color: typing.c,
              background: noteStyle(1, typing.c).background,
              textShadow: noteHaloShadow(NOTE_FONT * typing.s * scale),
              padding: NOTE_PAD * typing.s * scale,
              borderRadius: NOTE_RADIUS * typing.s * scale,
              caretColor: typing.c,
            }}
          />
        )}
        {frameBox && (
          // D21/D26: the note frame with its resize handles; a press on one is a
          // resize. Touch hides them while typing (the bar owns the typing).
          <div className="absolute inset-0" style={{ pointerEvents: "none" }}>
            <RegionSelection
              box={{ x: offsetX + frameBox.x * scale, y: offsetY + frameBox.y * scale, w: frameBox.w * scale, h: frameBox.h * scale }}
              region={{ x: frameBox.x, y: frameBox.y, width: frameBox.w, height: frameBox.h }}
              mask={false}
              tag={null}
              handles={typing && coarse ? "none" : coarse ? "corners" : "all"}
              coarse={coarse}
            />
          </div>
        )}
        {selMark && selMark.type === "text" && selBox && !typing && (
          // #2: inside the VISIBLE editor area, never just the image - above the
          // note, else below, then clamped left/right with an 8px margin.
          <div
            ref={pillRef}
            data-note-toolbar=""
            className="absolute flex gap-1"
            style={pillPos}
          >
            <button type="button" className={noteButton + " gap-1.5"} onClick={() => beginNote({ x: selMark.x, y: selMark.y }, selected)} data-note-edit="">
              <CaptureIcon name="edit" />
              Edit text
            </button>
            <button type="button" className={noteButton + " gap-1.5"} onClick={deleteSelected} data-note-delete="">
              <CaptureIcon name="delete" />
              Delete
            </button>
          </div>
        )}
      </div>
        {/* The 28px status line is its OWN row under the stage, not an
            overlay: zoomed, an absolute line sat on the image with no surface
            behind it. The count is the top bar's on phone - one element,
            one place (the desktop row shows it). */}
        <div aria-hidden="true" className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-surface px-4 text-xs text-text-muted" data-editor-status="">
          {/* One action row: the hint lives here now, not in a second bar (the
              phone's own bar keeps its own). */}
          {desktop && (
            <span className="min-w-0 flex-1 truncate" data-editor-hint="">
              {typing ? "Enter to finish · Esc to cancel" : hintFor(tool, coarse)}
            </span>
          )}
          {desktop && (
            <span data-editor-count="">
              {count === 0 ? "No marks yet" : count === 1 ? "1 mark" : `${count} marks`}
            </span>
          )}
        </div>
      {/* The notices bar under the canvas: a failed save (E6) stays in the
          editor with the marks kept. */}
      {saveError && (
        <div role="alert" data-editor-error="" className="border-b border-border bg-surface px-4 py-2 text-sm text-text-primary">
          {saveError}
        </div>
      )}
      {typing && coarse ? (
        // The docked note bar (§3h.3, D14): it sits on top of the on-screen
        // keyboard and replaces the hint row while a note is typed.
        <div
          ref={barRef}
          data-note-bar=""
          className="fixed inset-x-0 z-20 flex items-center gap-2 border-t border-border bg-surface px-4 py-2.5"
          style={{ bottom: dock }}
        >
          <input
            id="capture-note-bar"
            ref={inputRef}
            value={typing.text}
            placeholder="Type a note"
            aria-label="Note text"
            enterKeyHint="done"
            autoCapitalize="sentences"
            data-note-input=""
            className="min-h-11 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 text-text-primary outline-none"
            // 16px: below that iOS Safari zooms the page on focus (§3h.3).
            style={{ fontSize: 16 }}
            onInput={(e) => {
              const text = e.currentTarget.value;
              setTyping((t) => (t ? { ...t, text } : t));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                endNoteToStage(true);
              }
            }}
            // Dismissing the keyboard commits too (§3h.3: there is no Esc).
            onBlur={() => endNote(true)}
          />
          <button type="button" className={BTN} aria-label="Done typing" onClick={() => endNoteToStage(true)} data-note-bar-done="">
            ✓
          </button>
        </div>
      ) : (
      <>
      {/* §3g: the discard confirm is inline in the footer, never confirm(). */}
      {confirmDiscard ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-2.5" data-editor-confirm="">
          <span className="min-w-0 flex-1 text-sm text-text-primary">
            Discard {count === 1 ? "1 mark" : `${count} marks`}?
          </span>
          <button
            ref={keepRef}
            type="button"
            className={BTN}
            onClick={() => {
              setConfirmDiscard(false);
              // T29: back to the marks, not to whichever footer control replaces this one.
              stageRef.current?.focus();
            }}
            data-editor-keep=""
          >
            Keep editing
          </button>
          <button
            type="button"
            className={BTN}
            onClick={() => {
              setConfirmDiscard(false);
              onCancel();
            }}
            data-editor-discard=""
          >
            Discard
          </button>
        </div>
      ) : desktop ? null : (
      <>
      {/* Row A (§3h.1): the swipeable rail, with Undo and Done pinned outside it. */}
      <div className="flex h-11 items-center gap-2 border-t border-border bg-surface" data-editor-rail-row="">
        <div className="relative min-w-0 flex-1" data-editor-rail="" data-overflow={railFades}>
          <div
            ref={railRef}
            role="group"
            aria-label="Edit tools"
            className="-my-1.5 flex items-center gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain py-1.5 pl-4 pr-1 snap-x snap-proximity [scroll-padding-inline-start:1rem] [scrollbar-width:none] [touch-action:pan-x] [&::-webkit-scrollbar]:hidden"
            data-editor-rail-scroll=""
          >
            <div role="group" aria-label="Tool" data-rail-group="tool" className="flex shrink-0 snap-start items-center gap-2">
              {TOOLS.map((t) => (
                <button key={t.id} type="button" className={TOOL + " min-h-11 min-w-11 justify-center"} aria-pressed={tool === t.id} aria-label={t.label} title={`${t.label} (${t.key})`} onClick={() => pickTool(t.id)} disabled={saving} data-tool={t.id}>
                  <ToolIcon id={t.id} />
                </button>
              ))}
            </div>
            <span aria-hidden="true" className="h-6 w-px shrink-0 bg-border" />
            <div role="radiogroup" aria-label="Color" data-rail-group="color" className="flex shrink-0 snap-start items-center gap-2">
              {COLORS.map((c, i) => swatch(c, COLOR_NAMES[i]!, i, true))}
            </div>
            <span aria-hidden="true" className="h-6 w-px shrink-0 bg-border" />
            <div role="group" aria-label="View" data-rail-group="view" className="flex shrink-0 snap-start items-center gap-2">
              <button type="button" className={TOOL + " min-h-11 min-w-11 justify-center"} onClick={resetView} disabled={saving} data-editor-fit="">
                Fit
              </button>
              {/* Always the last rail item (§3h.1). */}
              <button type="button" className={TOOL + " min-h-11 min-w-11 justify-center"} onClick={clearAll} disabled={saving || count === 0} data-editor-clear="">
                <CaptureIcon name="clear" />
                Clear all
              </button>
            </div>
          </div>
          {/* The fade follows the measured overflow at every width: on a phone
              the rail overflows too (the last tool sat under the pinned Undo
              with no fade), so gating it on the desktop width hid it there. */}
          {(railFades === "start" || railFades === "both") && (
            <span aria-hidden="true" data-rail-fade="start" className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-surface" />
          )}
          {(railFades === "end" || railFades === "both") && (
            <span aria-hidden="true" data-rail-fade="end" className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-surface" />
          )}
        </div>
        {/* Pinned: these never scroll with the rail. */}
        <button type="button" className={BTN + " min-h-11 min-w-11 justify-center"} aria-label="Undo" onClick={undo} disabled={saving || !canUndo(history)} data-editor-undo="">
          <CaptureIcon name="undo" />
        </button>
        <button
          type="button"
          className={BTN_FILLED + " min-h-11 min-w-11 justify-center"}
          onClick={save}
          disabled={saving}
          aria-busy={saving || undefined}
          data-editor-done=""
        >
          {saving ? "Saving..." : "Done"}
        </button>
      </div>
      {/* Row B (§3h.1): the hint only. */}
      <div className="border-t border-border bg-surface px-4 pt-1 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <span className="block min-w-0 truncate text-sm text-text-muted" data-editor-hint="">
          {typing ? "Enter to finish · Esc to cancel" : hintFor(tool, coarse)}
        </span>
      </div>
      </>
      )}
      </>
      )}
    </div>
  );
}
