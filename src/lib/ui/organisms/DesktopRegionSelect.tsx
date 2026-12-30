import React from "react";
import type { Region } from "../../desktop-capture";
import { HANDLES, regionArg, regionDraftLabel, regionLabel, type Box, type Handle } from "../../../web/my/session/[name]/desktop-preview";

/** Shared button/link styles: each caller's own, passed in so this file stays standalone. */
export type RegionSelectStyles = { btn: string; link: string };

/** The region text field: present on the pages where a region is typed, absent where it is only dragged. */
export type RegionInput = {
  /** The input's id; its error message is `${id}-error`. */
  id: string;
  text: string;
  error: string | null;
  onChange: (text: string) => void;
  /** A submit (Enter or the form's own): the caller parses, refuses, or applies. */
  onSubmit: () => void;
};

/**
 * The region line: the applied region (or the live draft while one is being
 * selected), Reset to full screen, an optional text field, and an optional
 * note on why no region can be selected here. It only displays and requests:
 * the page owns the stream and the region state.
 */
export function RegionLine({
  region,
  draft,
  desktop,
  styles,
  onReset,
  input = null,
  unavailable = null,
}: {
  region: Region | null;
  draft: Region | null;
  desktop: boolean;
  styles: RegionSelectStyles;
  onReset: () => void;
  input?: RegionInput | null;
  /** Shown only when the caller knows a region cannot be picked: e.g. an unknown capture scale. */
  unavailable?: string | null;
}) {
  return (
    <>
      {input && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            input.onSubmit();
          }}
          className="flex flex-wrap items-center gap-2"
          data-desktop-region-form=""
        >
          <label htmlFor={input.id} className="text-xs text-text-muted">
            Region
          </label>
          <input
            id={input.id}
            value={input.text}
            onInput={(e) => input.onChange((e.target as HTMLInputElement).value)}
            placeholder="full screen"
            inputMode="numeric"
            spellCheck={false}
            aria-invalid={input.error ? true : undefined}
            aria-describedby={input.error ? `${input.id}-error` : undefined}
            className="min-h-10 w-40 min-w-0 rounded-lg border border-border bg-surface px-2 font-code text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
          />
          {input.error && (
            <span id={`${input.id}-error`} role="alert" className="w-full text-xs text-orange">
              {input.error}
            </span>
          )}
        </form>
      )}
      <span className="flex min-w-0 flex-wrap items-center gap-x-2" data-desktop-region-line="">
        <span className="whitespace-nowrap font-code text-xs text-text-primary" data-desktop-region="">
          {draft ? regionDraftLabel(draft) : regionLabel(region)}
        </span>
        {region && (
          <button type="button" className={styles.link + (desktop ? "" : " min-h-11")} onClick={onReset} data-desktop-reset="">
            Reset to full screen
          </button>
        )}
        {unavailable && (
          <span className="text-xs text-text-muted" data-desktop-region-unavailable="">
            {unavailable}
          </span>
        )}
      </span>
    </>
  );
}

/**
 * The selection drawn over the preview (the dimming mask while it is being
 * made) with its x,y,w,h tag. Rendered inside the preview box, positioned in
 * px relative to it, so it takes the box as given.
 */
export function RegionSelection({
  box,
  region,
  mask = true,
  tag,
  handles = "none",
  coarse = false,
}: {
  box: Box | null;
  region: Region | null;
  /** The 9999px dimming spread. Default true; the editor passes false. */
  mask?: boolean;
  /** The x,y,w,h tag. Default regionArg(region); null draws none. */
  tag?: React.ReactNode | null;
  /** Resize handles. Default "none", as the Desktop tab draws it. */
  handles?: "none" | "all" | "corners";
  /** The handle hit size: false 16x16, true 44x44 (D26). */
  coarse?: boolean;
}) {
  if (!box || !region) return null;
  const shown = SHOWN_HANDLES[handles];
  const hit = coarse ? 44 : 16;
  // The hit area stays the touch target (44px coarse, 16px fine) but it is
  // invisible; what is drawn is a dot inside it - a solid 44px circle covered
  // the note's own text on a phone.
  const dot = coarse ? 16 : 10;
  return (
    // 3px accent + 2px white halo, like the context image's frame; the 9999px
    // spread is the dimming mask while the selection is being made.
    <div
      aria-hidden="true"
      data-desktop-selection=""
      className={
        // Whole class names, never built by concatenation: the CSS scanner
        // only sees literal strings, so a spliced class gets no rule at all.
        "pointer-events-none absolute border-[3px] border-[#0b6560] " +
        (mask
          ? "shadow-[0_0_0_2px_#fff,0_0_0_9999px_rgb(0_0_0/0.35)]"
          : "shadow-[0_0_0_2px_#fff]")
      }
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    >
      {tag === undefined ? (
        <span className="absolute left-0 top-0 whitespace-nowrap bg-[#1d1d1b] px-1 font-code text-xs text-white">{regionArg(region)}</span>
      ) : (
        tag
      )}
      {/* Only the handles take pointer events; the frame stays pointer-events-none. */}
      {shown.map((h) => (
        <span
          key={h}
          data-region-handle={h}
          className="pointer-events-auto absolute flex items-center justify-center"
          style={{ ...handleOffset(h, box), width: hit, height: hit, marginLeft: -hit / 2, marginTop: -hit / 2 }}
        >
          {/* The visible dot inside the hit area: accent with the white ring. */}
          <span
            data-region-handle-dot=""
            className="block rounded-full bg-[#0b6560] shadow-[0_0_0_1px_#fff]"
            style={{ width: dot, height: dot }}
          />
        </span>
      ))}
    </div>
  );
}

/** Touch gets the corners only: 8 handles at 44px overlap on a small box (D26). */
const SHOWN_HANDLES: Record<"none" | "all" | "corners", readonly Handle[]> = {
  none: [],
  all: HANDLES,
  corners: ["nw", "ne", "se", "sw"],
};

/** Where a handle sits on the box: its corner or edge midpoint, in the box's px. */
function handleOffset(h: Handle, box: { w: number; h: number }): { left: number; top: number } {
  const left = h.includes("w") ? 0 : h.includes("e") ? box.w : box.w / 2;
  const top = h.includes("n") ? 0 : h.includes("s") ? box.h : box.h / 2;
  return { left, top };
}

export default RegionLine;
