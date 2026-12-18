import { useRef, useState } from "react";
import type { Region } from "../../desktop-capture";
import type { FrameGeometry } from "../../desktop-geometry";
import { boxFromRegion, centeredRegion, containedBox, dragBox, nudgeRegion, regionFromDrag, type Box } from "../../../web/my/session/[name]/desktop-preview";

/** Under this many px a press is a click, not a selection. */
export const MIN_DRAG_PX = 4;

/** The painted (object-contain) image rect of the frame, in client px, plus its box inside the element. */
export type PaintedRect = { img: DOMRect; painted: Box };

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
}: {
  geometry: FrameGeometry;
  canSelect: boolean;
  onApply: (region: Region) => void;
  /** An edit was cancelled (Escape): the draft is dropped. */
  onCancel?: () => void;
  onAnnounce?: (message: string) => void;
}) {
  const [draft, setDraft] = useState<Region | null>(null);
  const [editing, setEditing] = useState(false);
  const drag = useRef<{ from: { x: number; y: number }; img: DOMRect; painted: Box } | null>(null);

  /** The frame image, measured: letterboxing is not part of the picture. */
  const paintedRect = (img: HTMLImageElement | null): PaintedRect | null => {
    const pixels = geometry.pixels;
    if (!img || !pixels) return null;
    const rect = img.getBoundingClientRect();
    const painted = containedBox({ w: rect.width, h: rect.height }, pixels);
    return painted ? { img: rect, painted } : null;
  };

  const point = (e: { clientX: number; clientY: number }, at: PaintedRect) => ({
    x: e.clientX - at.img.left - at.painted.x,
    y: e.clientY - at.img.top - at.painted.y,
  });

  const reset = () => {
    drag.current = null;
    setEditing(false);
    setDraft(null);
  };

  const onPointerDown = (e: React.PointerEvent, img: HTMLImageElement | null) => {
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
    drag.current = { from, ...at };
    setEditing(false);
    setDraft(null);
  };

  const dragRegion = (e: { clientX: number; clientY: number }): { region: Region | null; box: Box } | null => {
    const current = drag.current;
    if (!current) return null;
    const size = { w: current.painted.w, h: current.painted.h };
    const box = dragBox(current.from, point(e, current), size);
    return { region: regionFromDrag(box, size, geometry), box };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRegion(e);
    if (d) setDraft(d.region);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRegion(e);
    drag.current = null;
    if (!d) return;
    if (d.box.w < MIN_DRAG_PX || d.box.h < MIN_DRAG_PX || !d.region) {
      setDraft(null);
      return;
    }
    setDraft(null);
    onApply(d.region);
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
      onAnnounce?.("Region selection cancelled.");
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (editing && draft) {
        setDraft(null);
        setEditing(false);
        onApply(draft);
      } else if (canSelect && bounds) {
        const start = centeredRegion(bounds);
        setEditing(true);
        setDraft(start);
        onAnnounce?.(`Editing region. ${regionDraftText(start)}`);
      }
      return;
    }
    if (e.key.startsWith("Arrow") || e.key === " ") {
      // The focused preview owns these keys even outside editing: otherwise
      // they would scroll the dialog under the user's focus.
      e.preventDefault();
      if (editing && draft && bounds && e.key !== " ") setDraft(nudgeRegion(draft, bounds, e.key, e.shiftKey));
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
