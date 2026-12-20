import { useRef, useState } from "react";
import type { Region } from "../../desktop-capture";
import { REGION_STEP, boxFromRegion, centeredRegion, containedBox, dragBox, moveRegion, nudgeRegion, regionFromDrag, resizeRegion, type Box, type Handle, type Size } from "../../../web/my/session/[name]/desktop-preview";

/** Under this many px a press is a click, not a selection. */
export const MIN_DRAG_PX = 4;

/** The painted (object-contain) image rect of the frame, in client px, plus its box inside the element. */
export type PaintedRect = { img: { left: number; top: number; width: number; height: number }; painted: Box; pixels: { w: number; h: number } };

/** What a press grabbed: an existing region, moved or resized by one of its handles (D20). */
export type Grab = { from: Region; handle: Handle | "move" };

/**
 * What a drag measures against: the captured frame's region and pixel size
 * (the desktop pages' FrameGeometry), or just the image's own pixel size for a
 * stage that shows the capture at its natural size (the editor).
 */
export interface DragGeometry {
  region: Region | null;
  pixels: { w: number; h: number } | null;
}

/**
 * Region selection over a desktop frame: pointer drag, keyboard editing, and
 * the selection box drawn over the preview. It owns only the draft and the
 * drag in progress; the applied region and the stream stay with the page,
 * which receives one `apply` when a selection is committed.
 *
 * Geometry is never guessed: a drag needs the server's measured
 * `geometry.region` and `geometry.pixels`, so `canSelect` is false until both
 * exist and the picture is current.
 */
export function useRegionDrag({
  geometry,
  canSelect,
  onApply,
  onCancel,
  onAnnounce,
  minSize,
  step,
  startRegion,
  onTap,
  labels,
  measureImage,
}: {
  geometry: DragGeometry;
  canSelect: boolean;
  onApply: (region: Region) => void;
  /** An edit was cancelled (Escape): the draft is dropped. */
  onCancel?: () => void;
  onAnnounce?: (message: string) => void;
  /** The smallest region a drag or a resize may make, in region units (D18). Default: none. */
  minSize?: Size | ((r: Region) => Size);
  /** The keyboard step, in region units. Default REGION_STEP. */
  step?: number;
  /** What Enter starts editing. Default centeredRegion(geometry.region). */
  startRegion?: () => Region | null;
  /** A press under MIN_DRAG_PX: a click, not a drag. Default: dropped. */
  onTap?: (at: { x: number; y: number }, grab: Grab | null) => void;
  /** The announcements; default the region ones the desktop pages already hear. */
  labels?: { editing?: (r: Region) => string; cancelled?: string };
  /**
   * Where the image is on screen, in client px. Default: the img element's own
   * box. A caller that places the image itself (the editor's stage) can give it
   * without a layout read, which also works in DOMs with no layout at all.
   */
  measureImage?: (img: HTMLImageElement | null) => { left: number; top: number; width: number; height: number } | null;
}) {
  const [draft, setDraft] = useState<Region | null>(null);
  const [editing, setEditing] = useState(false);
  // `geometry` is resolved at the press: its region is never null during a drag.
  const drag = useRef<{ from: { x: number; y: number }; img: PaintedRect["img"]; painted: Box; grab: Grab | null; geometry: { region: Region; pixels: PaintedRect["pixels"] } } | null>(null);

  /**
   * The frame image, measured: letterboxing is not part of the picture. Without
   * `geometry.pixels` the element's own natural size is the image size, which is
   * all an editor stage (an <img> at the capture's size) needs.
   */
  const paintedRect = (img: HTMLImageElement | null): PaintedRect | null => {
    if (!img) return null;
    const pixels = geometry.pixels ?? (img.naturalWidth && img.naturalHeight ? { w: img.naturalWidth, h: img.naturalHeight } : null);
    if (!pixels) return null;
    const rect = measureImage ? measureImage(img) : img.getBoundingClientRect();
    if (!rect) return null;
    const painted = containedBox({ w: rect.width, h: rect.height }, pixels);
    return painted ? { img: rect, painted, pixels } : null;
  };

  const point = (e: { clientX: number; clientY: number }, at: Pick<PaintedRect, "img" | "painted">) => ({
    x: e.clientX - at.img.left - at.painted.x,
    y: e.clientY - at.img.top - at.painted.y,
  });

  const reset = () => {
    drag.current = null;
    setEditing(false);
    setDraft(null);
  };

  /**
   * A press. With no `grab` it creates a new region; with
   * one it moves or resizes that region, converted with the same factor a drag
   * uses, so the editor does no coordinate maths of its own.
   */
  const onPointerDown = (e: React.PointerEvent, img: HTMLImageElement | null, grab?: Grab) => {
    if (!canSelect || e.button !== 0) return;
    const at = paintedRect(img);
    if (!at) return;
    const from = point(e, at);
    if (from.x < 0 || from.y < 0 || from.x > at.painted.w || from.y > at.painted.h) return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* jsdom / released */
    }
    // The region a drag measures in: the frame's, or the whole image when the
    // caller has pixels but no frame region (an editor stage).
    const region = geometry.region ?? { x: 0, y: 0, width: at.pixels.w, height: at.pixels.h };
    drag.current = { from, img: at.img, painted: at.painted, grab: grab ?? null, geometry: { region, pixels: at.pixels } };
    setEditing(false);
    setDraft(grab ? grab.from : null);
  };

  const dragRegion = (e: { clientX: number; clientY: number }): { region: Region | null; box: Box } | null => {
    const current = drag.current;
    if (!current) return null;
    const size = { w: current.painted.w, h: current.painted.h };
    const to = point(e, current);
    const box = dragBox(current.from, to, size);
    if (!current.grab) return { region: regionFromDrag(box, size, current.geometry), box };
    const bounds = current.geometry.region;
    // The same factor regionFromDrag scales by: region units per painted px.
    const dx = (to.x - current.from.x) * (bounds.width / size.w);
    const dy = (to.y - current.from.y) * (bounds.height / size.h);
    const { from, handle } = current.grab;
    const region =
      handle === "move"
        ? moveRegion(from, dx, dy, bounds)
        : resizeRegion(from, handle, dx, dy, bounds, sizeFor(from));
    return { region, box };
  };

  /** `minSize` resolved for a region: the option may be a function of it. */
  const sizeFor = (r: Region): Size =>
    typeof minSize === "function" ? minSize(r) : (minSize ?? { width: 0, height: 0 });

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRegion(e);
    if (d) setDraft(d.region);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const current = drag.current;
    const d = dragRegion(e);
    drag.current = null;
    if (!d || !current) return;
    // A grab starts at the press, so its box is measured from the press point:
    // a resize's distance shows in w/h, not in x/y, so the pointer's own travel
    // is what tells a drag from a click (a handle on the note's edge would
    // otherwise always look like a click).
    const bounds = current.geometry.region;
    let travelled: boolean;
    if (current.grab) {
      const to = point(e, current);
      travelled = Math.max(Math.abs(to.x - current.from.x), Math.abs(to.y - current.from.y)) >= MIN_DRAG_PX;
    } else {
      travelled = d.box.w >= MIN_DRAG_PX && d.box.h >= MIN_DRAG_PX;
    }
    setDraft(null);
    if (!travelled || !d.region) {
      // A click: the caller may want to select what it hit, in region units.
      const { w, h } = current.painted;
      onTap?.(
        { x: current.from.x * (bounds.width / w) + bounds.x, y: current.from.y * (bounds.height / h) + bounds.y },
        current.grab,
      );
      return;
    }
    // Grown to the minimum, then clamped inside the image.
    const min = sizeFor(d.region);
    onApply(resizeRegion(d.region, "se", Math.max(0, min.width - d.region.width), Math.max(0, min.height - d.region.height), bounds, min));
  };

  const onPointerCancel = () => {
    drag.current = null;
    setDraft(null);
  };

  /** Keyboard alternative: Enter starts/applies, arrows move, Shift+arrows resize, Esc cancels. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const bounds = geometry.region;
    if (editing && e.key === "Escape") {
      // Cancels the edit only; it must not reach the dialog's close handler.
      e.preventDefault();
      e.stopPropagation();
      reset();
      onCancel?.();
      onAnnounce?.(labels?.cancelled ?? "Region selection cancelled.");
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (editing && draft) {
        setDraft(null);
        setEditing(false);
        onApply(draft);
      } else if (canSelect && bounds) {
        const start = startRegion?.() ?? centeredRegion(bounds);
        if (!start) return;
        setEditing(true);
        setDraft(start);
        onAnnounce?.(labels?.editing?.(start) ?? `Editing region. ${regionDraftText(start)}`);
      }
      return;
    }
    if (e.key.startsWith("Arrow") || e.key === " ") {
      // The focused preview owns these keys even outside editing: otherwise
      // they would scroll the dialog under the user's focus.
      e.preventDefault();
      if (!editing || !draft || !bounds || e.key === " ") return;
      if (!e.shiftKey) {
        setDraft(nudgeRegion(draft, bounds, e.key, false, step ?? REGION_STEP));
        return;
      }
      // Shift+arrow resizes from the bottom-right, never below the minimum and
      // never past the bounds (resizeRegion clamps both).
      const next = nudgeRegion(draft, bounds, e.key, true, step ?? REGION_STEP);
      const min = sizeFor(next);
      setDraft(resizeRegion(next, "se", Math.max(0, min.width - next.width), Math.max(0, min.height - next.height), bounds, min));
    }
  };

  /** The draft as a box in px inside the preview element (not the painted image). */
  const selectionBox = (view: HTMLElement | null, img: HTMLImageElement | null): Box | null => {
    const at = paintedRect(img);
    if (!draft || !view || !at) return null;
    const box = boxFromRegion(draft, { w: at.painted.w, h: at.painted.h }, geometry.region);
    if (!box) return null;
    const origin = view.getBoundingClientRect();
    return { x: at.img.left - origin.left + at.painted.x + box.x, y: at.img.top - origin.top + at.painted.y + box.y, w: box.w, h: box.h };
  };

  return { draft, editing, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onKeyDown, selectionBox, reset, paintedRect };
}

/** The draft's label, e.g. "Region: 10,20 · 300×200". Kept local so the hook has no UI dependency. */
function regionDraftText(r: Region): string {
  return `Region: ${r.x},${r.y} · ${r.width}×${r.height}`;
}

export default useRegionDrag;
