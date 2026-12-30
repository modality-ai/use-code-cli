import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CDP_ABORTED, SEE_FLIGHT_HEADER, TAB_NOT_FRONT, type PickCapture, type PickNode, type PickResult, type RankRow, type ScanRow, type ShadowRect, type TabPin, type TabRow } from "../../../../lib/see-pick";
import { useMediaQuery } from "./project-sessions";
import { useDebounce } from "reshow-hooks";
import {
  AIM_OFFSET,
  HOLD_MS,
  TAP_SLOP,
  ADVISORY_BOX_CAP,
  advisoryBoxes,
  ancestry,
  appendNote,
  capMoreText,
  chainAt,
  classify,
  pickMessage,
  runLine,
  contentOnlyNotice,
  kindBadgeLabel,
  jpegCaption,
  docRectToImage,
  errorView,
  captureImageSize,
  imageToDoc,
  isStale,
  LIVE_COUNT_DEBOUNCE_MS,
  liveCountEligible,
  markerLine,
  matchesText,
  nearestScroll,
  pageCutOff,
  viewScale,
  viewToDoc,
  wheelZoomFactor,
  zoomAt,
  zoomStep,
  ZOOM_FIT,
  ZOOM_MAX,
  ZOOM_MIN,
  type PreviewView,
  pickedAnnouncement,
  pickUnverified,
  placeTag,
  rectMoved,
  rectOf,
  selectorProblem,
  step,
  tagLabel,
  verdictOf,
  locationStrip,
  previewCrop,
  PREVIEW_BOX,
  PREVIEW_TEXT,
  type CaptureMeta,
  buildList,
  listAnnouncement,
  queryTerms,
  listCapNotice,
  listEmptyText,
  listPickCaption,
  listPickRequest,
  LIST_VISIBLE_NOTE,
  NOT_VERIFIED_OUTSIDE,
  shadowHostCaption,
  NO_NAME,
  optionName,
  roleLabel,
  typeAhead,
  SECTION_LABEL,
  type ListItem,
  type ListModel,
  type CaptureData,
  type ErrorView,
  type Rect,
  CONTEXT_ATTACH_FAILED,
  CONTEXT_MISSING,
  CONTEXT_MISSING_UNPLACED,
  CONTEXT_WILL_SKIP,
  CONTEXT_WILL_SKIP_UNPLACED,
  placeInScan,
  contextPlan,
  editChip,
  railOverflow,
  type RailOverflow,
  tabChipLabel,
  tabChipRow,
  tabChipText,
  capturedTabIndex,
  staleTabBanner,
  tabErrorView,
  BROWSER_UNREACHABLE_TITLE,
  TAB_NOT_IN_FRONT_NOTE,
  tabSelectedAnnouncement,
  tabsAnnouncement,
  TABS_EMPTY_TEXT,
  TAB_SWITCH_SIDE_EFFECT,
} from "./SelectorPickerModel";
import type { AppendNote, PickShot } from "./SelectorPickerModel";
import { contextImageApi, isAbortError, newContextId } from "./context-image";
import { connectSseStream } from "../../sse-stream";
import {
  DESKTOP_ATTACH_FAILED,
  DESKTOP_PICK_WINDOW,
  DESKTOP_TOO_LARGE,
  DESKTOP_PRIVACY,
  DESKTOP_SPACES_PRIVACY,
  captureMenu,
  desktopCaptureBody,
  desktopErrorView,
  desktopMessage,
  desktopEventEndsStream,
  desktopHttpError,
  desktopGeometryText,
  desktopReducer,
  desktopStatusText,
  desktopStreamUrl,
  displayRegionNote,
  findCaptureOption,
  initialDesktopState,
  parseDesktopEvent,
  parseSpacesReply,
  REGION_UNAVAILABLE,
  regionLabel,
  spaceRecaptureLabel,
  spaceShotNote,
  desktopWindowMessage,
  parseSpaceWindowsReply,
  spaceWindowsEmpty,
  spaceWindowsHeading,
  spaceWindowsLoading,
  windowLabel,
  windowPreviewCaption,
  type SpaceShot,
  type SpaceWindow,
  type CaptureOption,
  type SpaceSources,
} from "./desktop-preview";
import { MAIN_DISPLAY, type Region } from "../../../../lib/desktop-capture";
import CaptureEditor, { type CaptureSave } from "./CaptureEditor.client";
import { editedLine, editLimit, markCount, type EditMarks } from "./capture-edit-model";
import { CaptureIcon } from "./capture-icons";
import { RegionLine, RegionSelection } from "../../../../lib/ui/organisms/DesktopRegionSelect";
import { useRegionDrag } from "../../../../lib/ui/organisms/useRegionDrag";

/**
 * Selector picker overlay (phrase-14 spec v3.2, flow §1–§5): pick an element
 * on a fresh screenshot of the connected browser, get a measurable selector,
 * and append a `use-code-cli see` line (or a capture's [image: …] marker) to
 * the chat input. Opened from the 🎯 button in ChatInput; mounted only while
 * open, so every open is a fresh V1 capture (P4).
 */

/** V5: the title, then the next step (spec v3.6). */
const PICK_MISS_TITLE = "Can't identify an element here.";
const PICK_MISS_TEXT = `${PICK_MISS_TITLE} Try the Element list, or type a selector.`;
/** Long pages: a page capture holds only the viewport (WANDA wording, interim). */
const CUT_OFF_TEXT = "Only the visible part of the page is captured.";
/** Spec v3.3 §8: the centre-seeded keyboard start. */
const CENTRE_SEED_TEXT = "Keyboard picking starts at the centre; use ↑/↓ to change element.";

type ApiResult<T> = { success: true; data: T } | { success: false; error: string; code?: string };

/** True for the reply of a request its caller aborted (S3a/S3e): never shown. */
const wasAborted = (r: { success: boolean; code?: string }) => !r.success && r.code === CDP_ABORTED;
/** What the page answers about a typed selector: its count, the first places, and the scan's row of the first match. */
type Lookup = { count: number; rects: ShadowRect[]; first?: ScanRow };
/** The see calls the picker tracks for abort (S3e). */
type FlightKind = "rect" | "pick" | "rank" | "count" | "capture" | "desk-windows" | "desk-window-capture" | "desk-capture";
/** S7: the kinds whose newer request also supersedes the older one on the server (the gated CDP routes). */
const SERVER_SUPERSEDED: ReadonlySet<FlightKind> = new Set<FlightKind>(["rect", "pick", "count"]);

/** A view in one line: what happened, then the next step. */
const viewText = (v: ErrorView) => (v.hint ? `${v.title} ${v.hint}` : v.title);

async function post<T>(url: string, body: unknown, signal?: AbortSignal, flight?: string): Promise<ApiResult<T>> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (flight) headers[SEE_FLIGHT_HEADER] = flight;
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    const d = await r.json().catch(() => null);
    if (d && typeof d === "object" && typeof d.success === "boolean") return d as ApiResult<T>;
    return { success: false, error: `The server answered ${r.status} without a result.`, code: "server" };
  } catch (err) {
    if (signal?.aborted) return { success: false, error: CDP_ABORTED, code: CDP_ABORTED };
    return { success: false, error: String(err), code: "server" };
  }
}

/** P4: the last appended selector is offered under Recent; the pick itself is never restored. */
const RECENT_KEY = "use-code-cli:selector-picker:recent";
const storage = (): Storage | null => (typeof window === "undefined" ? null : (window.localStorage ?? null));
function readRecent(): string | null {
  try {
    return storage()?.getItem(RECENT_KEY) ?? null;
  } catch {
    return null;
  }
}
function writeRecent(selector: string) {
  try {
    storage()?.setItem(RECENT_KEY, selector);
  } catch {
    // private mode: Recent just stays empty
  }
}

const EDIT_KEY = "use-code-cli:selector-picker:edit";
function readEdit(): boolean {
  try {
    return storage()?.getItem(EDIT_KEY) === "on";
  } catch {
    return false;
  }
}
function writeEdit(on: boolean) {
  try {
    storage()?.setItem(EDIT_KEY, on ? "on" : "off");
  } catch {
    // private mode: the choice lasts until the picker closes
  }
}

/** §1b opt-out, default on: stored only when the user turns it off. */
const ATTACH_KEY = "use-code-cli:selector-picker:attach-context";
function readAttach(): boolean {
  try {
    return storage()?.getItem(ATTACH_KEY) !== "off";
  } catch {
    return true;
  }
}
function writeAttach(on: boolean) {
  try {
    storage()?.setItem(ATTACH_KEY, on ? "on" : "off");
  } catch {
    // private mode: the choice lasts until the picker closes
  }
}

const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/**
 * T31b: FOCUSABLE matches by attributes only; controls the current view hides
 * (display:none, e.g. the Zoom group and the page panel on Element list) still
 * match, and focus() on them does nothing. Rendered = not hidden by display or
 * visibility, itself or by an ancestor. Without checkVisibility, focusInOrder's
 * own check (did focus land?) still catches them.
 */
const rendered = (el: HTMLElement): boolean =>
  typeof el.checkVisibility === "function" ? el.checkVisibility({ visibilityProperty: true }) : true;

/** Focus the first candidate that really takes focus; null when none does. */
function focusInOrder(candidates: Iterable<HTMLElement>): HTMLElement | null {
  for (const el of candidates) {
    if (!rendered(el)) continue;
    el.focus();
    if (el.ownerDocument.activeElement === el) return el;
  }
  return null;
}

const BTN =
  "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-surface px-3.5 text-sm text-text-primary hover:enabled:bg-border/30 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";
const BTN_PRIMARY =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-accent-collaboration bg-accent-collaboration px-3.5 text-sm font-semibold text-surface hover:enabled:brightness-110 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";
const LINK =
  "cursor-pointer rounded-sm text-xs text-text-primary underline underline-offset-2 hover:text-accent-collaboration focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";

/** rAF with a setTimeout fallback: the test DOM has no requestAnimationFrame. */
const nextFrame = (f: FrameRequestCallback): number =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(f) : (setTimeout(() => f(0), 16) as unknown as number);
const cancelFrame = (id: number) => {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  else clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

/**
 * One definition per toolbar control (§3g, mobile toolbar §5), consumed by both
 * render branches - today's desktop rows and the <1024px rail - so the disabled
 * logic, the handler and the copy exist exactly once.
 *
 * `short` is the visible label below 1024px; the full `label` then becomes the
 * `aria-label`, so the visible text stays contained in the accessible name
 * (WCAG 2.5.3 label in name). A busy control drops `short`, so its "Capturing..."
 * text is its own name.
 */
type Ctl = {
  id: string;
  /** Visible label on desktop; the accessible name whenever `short` is set. */
  label: string;
  /** Visible label below 1024px, when it has to be shorter than `label`. */
  short?: string;
  /** An explicit accessible name in both branches (a glyph, or a re-worded action). */
  aria?: string;
  /** A checkbox control toggles instead of clicking. */
  onClick?: () => void;
  disabled?: boolean;
  /** Clear stays in the tab order while unusable: aria-disabled, not disabled (§3e). */
  soft?: boolean;
  busy?: boolean;
  primary?: boolean;
  /** false = rendered in neither branch; nothing is ever hidden-but-focusable (§4c). */
  visible?: boolean;
  /** Extra classes in both branches. */
  cls?: string;
  /** Extra classes on the desktop branch only (today's exact sizes). */
  deskCls?: string;
  /** A checkbox control (the Edit chip): checked state and the toggle handler. */
  checkbox?: boolean;
  checked?: boolean;
  onToggle?: () => void;
  /** A `data-` hook, stamped by whichever branch renders. */
  data?: string;
};

/** The zoom readout rides with the rail's View group; it is a span, not a control (§4c). */
type Readout = { id: string; readout: string; aria: string; cls: string; data?: string };
type RailItem = Ctl | Readout;
const isReadout = (i: RailItem): i is Readout => "readout" in i;
type RailGroupDef = { id: string; label: string; items: RailItem[] };

/** One descriptor, rendered for the branch that asked for it. */
function CtlBtn({ c, mobile }: { c: Ctl; mobile?: boolean }) {
  const short = mobile ? c.short : undefined;
  if (c.checkbox) {
    return (
      <label className={(mobile ? "" : (c.deskCls ?? "")) + " inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-surface px-2.5 text-sm text-text-primary has-checked:border-accent-collaboration"} data-picker-edit-chip={c.id}>
        <input
          name={`picker-${c.id}`}
          type="checkbox"
          checked={!!c.checked}
          onChange={() => c.onToggle?.()}
          disabled={c.disabled}
          className="h-4 w-4 accent-accent-collaboration"
          data-picker-edit=""
        />
        {short ?? c.label}
      </label>
    );
  }
  return (
    <button
      type="button"
      className={(c.primary ? BTN_PRIMARY : BTN) + (mobile ? "" : (c.deskCls ?? "")) + (c.cls ?? "")}
      aria-label={c.aria ?? (short ? c.label : undefined)}
      onClick={c.onClick}
      disabled={c.soft ? undefined : c.disabled}
      aria-busy={c.busy || undefined}
      aria-disabled={(c.soft && c.disabled) || undefined}
      {...(c.data ? { [c.data]: "" } : null)}
    >
      {short ?? c.label}
    </button>
  );
}

/** A labelled slot of the rail: a nested role=group, snapped as one unit (§4a, §4c). */
function RailGroup({ g }: { g: RailGroupDef }) {
  return (
    <div role="group" aria-label={g.label} data-rail-group={g.id} className="flex shrink-0 snap-start items-center gap-2">
      {g.items.map((i) =>
        isReadout(i) ? (
          <span key={i.id} className={i.cls} aria-label={i.aria} {...(i.data ? { [i.data]: "" } : null)}>
            {i.readout}
          </span>
        ) : (
          <CtlBtn key={i.id} c={i} mobile />
        ),
      )}
    </div>
  );
}

/**
 * §3/§7: the tab listbox. Real listbox semantics (no combobox: no text input,
 * no free-form value), roving tabindex, Up/Down/Home/End/Enter/Esc. Rows show
 * the index, the title fragment, a URL only when known, and word markers
 * (Focused, Captured), never colour alone. The footer returns to following the
 * focused tab (the default mode).
 */
function TabListbox({
  id,
  rows,
  selected,
  loaded,
  focusedUrl,
  captureUrl,
  mobile,
  onSelect,
  onRescan,
  onClose,
  triggerRef,
}: {
  id: string;
  rows: TabRow[];
  selected: TabPin | null;
  loaded: boolean;
  focusedUrl: string | null;
  captureUrl: string | null;
  mobile: boolean;
  onSelect: (row: TabRow) => void;
  onRescan: () => void;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  /** T31: a pointer press on the trigger is in progress; its click closes the list. */
  const triggerPress = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // T31: leaving the list. Every press is seen first (capture phase) and never
  // stopped, so it still does its own job in the same click (Zoom in zooms, a
  // pick lands). A press on the trigger is only noted: the trigger's click
  // closes the list, once. Desktop: any other press outside closes it. Mobile:
  // the scrim covers the rest and closes it (handing focus to the chip).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      // The press's focus change (at mousedown) comes before its pointerup.
      triggerPress.current = !!target && !!triggerRef.current?.contains(target);
      if (triggerPress.current) return;
      if (mobile || !target || listRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    // Over by the release: a later keyboard Shift+Tab onto the trigger closes.
    const onPointerEnd = () => {
      triggerPress.current = false;
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
    };
  }, [mobile]);

  /**
   * T31: focus left the list completely, on both breakpoints. Only a real
   * destination outside counts: no relatedTarget is the window losing focus,
   * the rows unmounting while Rescan list reloads them, or a press that
   * focuses nothing (Safari buttons) - the list stays open for all of those.
   * Focus moving to the trigger by a pointer press is the trigger's click.
   */
  const onBlurList = (e: React.FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (!next || listRef.current?.contains(next)) return;
    if (triggerPress.current && triggerRef.current?.contains(next)) return;
    onClose();
  };

  /**
   * T31: Tab from a row: on to the next control after the list that really
   * takes focus (T31b: hidden ones are skipped), wrapping like the dialog's
   * trap; the chip if nothing else can. Then close: never onto BODY.
   */
  const tabOut = () => {
    const list = listRef.current;
    const dialog = list?.closest<HTMLElement>('[role="dialog"]');
    if (!list || !dialog) return;
    const all = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => !list.contains(el));
    const at = all.findIndex((el) => !!(list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    const ordered = at < 0 ? all : [...all.slice(at), ...all.slice(0, at)];
    const chip = triggerRef.current;
    focusInOrder(chip ? [...ordered.filter((el) => el !== chip), chip] : ordered);
    onClose();
  };
  // A stale pin (T26) must not highlight a row that is no longer in the list.
  const chipRow = tabChipRow(rows, selected);
  const selectedIndex = rows.findIndex((r) => r === chipRow);
  const [active, setActive] = useState(selectedIndex >= 0 ? selectedIndex : 0);
  const captured = capturedTabIndex(rows, captureUrl, focusedUrl);

  // rows.length: the list arrives after the popover opens, and the first row
  // only exists once it does. loaded (T23): opening re-reads the list, and
  // while it loads the rows are unmounted; they come back with the SAME
  // length (the list read at open), so without it focus never entered the
  // list. A focus already on the list's own controls (Rescan list) stays.
  useEffect(() => {
    if (!loaded) return;
    const el = optionRefs.current[active];
    if (!el) return;
    const current = el.ownerDocument.activeElement;
    if (current && current !== el && current.closest("[data-picker-tab-list]") && current.getAttribute("role") !== "option") return;
    el.focus();
  }, [active, rows.length, loaded]);

  const move = (next: number) => setActive(Math.max(0, Math.min(rows.length - 1, next)));
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // T27: Enter / Space on a focused button (Rescan list, empty-state Rescan)
    // must activate that button natively, not select the active tab and close
    // the list. The listbox owns these keys only when focus is on a role=option
    // row (or the listbox container itself, where a test or browser may target
    // the active row through the container).
    const target = e.target as HTMLElement | null;
    const onOption = target?.getAttribute?.("role") === "option" || (target === e.currentTarget && !!rows[active]);
    const keys: Record<string, (() => void) | undefined> = {
      ArrowDown: () => move(active + 1),
      ArrowUp: () => move(active - 1),
      Home: () => move(0),
      End: () => move(rows.length - 1),
      Enter: onOption ? () => {
        const row = rows[active];
        if (row) onSelect(row);
      } : undefined,
      " ": onOption ? () => {
        const row = rows[active];
        if (row) onSelect(row);
      } : undefined,
      Escape: () => {
        // T15: the topmost layer only. Like the filter field and the region
        // drag, it must not reach the dialog's own Escape (which closes all).
        e.preventDefault();
        e.stopPropagation();
        onClose();
        triggerRef.current?.focus();
      },
    };
    // T31: Tab from a row leaves the list forward and closes it. Shift+Tab
    // stays native: from a row it reaches Rescan list (above the rows, list
    // open), and from there it leaves upward, which the blur handler closes.
    // Tab from Rescan list is native too: the active row is next.
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && onOption && target !== e.currentTarget) {
      e.preventDefault();
      tabOut();
      return;
    }
    const act = keys[e.key];
    if (act) {
      e.preventDefault();
      act();
    } else if ((e.key === "Enter" || e.key === " ") && !onOption) {
      // Stop Enter/Space on a button from bubbling to the picker's own handlers
      // (e.g. Escape/Enter on the dialog), while leaving the button's default
      // click intact.
      e.stopPropagation();
    }
  };

  return (
    <>
    {/* <1024px the list is a bottom sheet of its own: anchored to the chip it was
        as narrow as the chip and opened upward into the scrolling body, which
        clipped everything but the footer. The scrim closes it on a tap outside and,
        like Escape, hands focus back to the chip. */}
    {mobile && (
      <div
        aria-hidden="true"
        data-picker-tab-scrim=""
        className="fixed inset-0 z-[55] bg-black/30"
        onClick={() => {
          onClose();
          triggerRef.current?.focus();
        }}
      />
    )}
    <div
      role="listbox"
      id={id}
      aria-label="Browser tabs"
      aria-busy={!loaded || undefined}
      ref={listRef}
      onKeyDown={onKeyDown}
      onBlur={onBlurList}
      data-picker-tab-list=""
      className={
        // Mobile: a fixed full-width sheet above the picker sheet. Desktop: anchored
        // to the chip with its own width, else the list shrinks to the longest title.
        (mobile
          ? "fixed inset-x-0 bottom-0 z-[60] max-h-[70dvh] rounded-t-[20px] border-t pb-[env(safe-area-inset-bottom)] "
          : "absolute left-0 top-full z-20 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-lg border ") +
        "flex flex-col overflow-hidden border-border bg-surface shadow-md"
      }
    >
      {mobile && <div aria-hidden="true" className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-sm bg-border" />}
      <div className={"flex items-center gap-2 border-b border-border px-3 text-xs font-semibold text-text-muted " + (mobile ? "min-h-11 px-4" : "py-2")}>
        <span>Browser tabs</span>
        <button type="button" className={LINK + " ml-auto"} onClick={onRescan}>
          Rescan list
        </button>
      </div>
      {!loaded ? (
        <div data-state="T0" aria-hidden="true" className="flex flex-col gap-1 p-2">
          {[0, 1, 2].map((n) => (
            <div key={n} className="h-9 rounded-lg bg-shell motion-safe:animate-pulse" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div data-state="T1" className="flex flex-wrap items-center gap-2 px-3 py-3 text-sm text-text-muted">
          <span>{TABS_EMPTY_TEXT}</span>
          <button type="button" className={BTN + " min-h-9"} onClick={onRescan}>
            Rescan
          </button>
        </div>
      ) : (
        <div className={(mobile ? "min-h-0 flex-1 " : "max-h-[50dvh] ") + "overflow-y-auto overscroll-contain p-1"} role="presentation">
          {rows.map((row, k) => {
            const isSelected = row === chipRow;
            const markers = [row.focused ? "Focused" : null, captured === row.index ? "Captured" : null].filter(Boolean).join(", ");
            return (
              <div
                key={row.index}
                ref={(el) => {
                  optionRefs.current[k] = el;
                }}
                role="option"
                aria-selected={isSelected}
                aria-setsize={rows.length}
                aria-posinset={k + 1}
                aria-label={`Tab ${row.index}: ${row.titleFragment}${markers ? ` (${markers})` : ""}`}
                tabIndex={k === active ? 0 : -1}
                data-tab-row={row.index}
                data-active={k === active || undefined}
                onClick={() => {
                  setActive(k);
                  onSelect(row);
                }}
                className={
                  "grid min-h-11 cursor-pointer grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-3 text-sm " +
                  (isSelected ? "bg-teal-soft font-semibold " : "hover:bg-border/30 ") +
                  (k === active ? "outline-2 -outline-offset-2 outline-accent-collaboration " : "")
                }
              >
                <span className="font-code text-xs text-text-muted">{row.index}</span>
                <span className="min-w-0">
                  <span className="block truncate">{row.titleFragment}</span>
                  {row.focused && focusedUrl && <span className="block truncate font-code text-xs text-text-muted">{focusedUrl}</span>}
                </span>
                <span className="flex flex-col items-end gap-0.5 text-xs text-text-muted">
                  {row.focused && <span>● Focused</span>}
                  {captured === row.index && <span>✓ Captured</span>}
                </span>
              </div>
            );
          })}
        </div>
      )}
      <div className={"flex items-center gap-2 border-t border-border py-2 " + (mobile ? "px-4" : "px-3")}>
        <span className="text-xs text-text-muted">{TAB_SWITCH_SIDE_EFFECT}</span>
      </div>
    </div>
    </>
  );
}

function KindBadge({ selector, unchecked }: { selector: string; unchecked?: boolean }) {
  // The label is derived from the selector kind (classify), never hardcoded per
  // call site, so an unresolved shadow path reads content-only exactly like @ref.
  const { icon, text } = kindBadgeLabel(selector);
  if (icon === "content") {
    return (
      <span
        data-kind-badge={classify(selector)}
        aria-label="Content only: no size check for this selector kind"
        className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm border border-dashed border-text-muted bg-surface px-1.5 py-0.5 font-code text-xs font-medium text-text-muted"
      >
        <span aria-hidden="true">◌</span>{text}
      </span>
    );
  }
  return (
    <span
      data-kind-badge="css"
      aria-label={"Measurable: CSS selector, size can be checked" + (unchecked ? " (not checked: browser unreachable)" : "")}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm border border-accent-collaboration bg-teal-soft px-1.5 py-0.5 font-code text-xs font-semibold text-text-primary"
    >
      <span aria-hidden="true" className="text-accent-collaboration">▣</span>{text}
      {unchecked && <span className="font-normal text-text-muted"> (not checked: browser unreachable)</span>}
    </span>
  );
}

function ErrorBox({ view, children }: { view: ErrorView; children?: React.ReactNode }) {
  return (
    <div data-error-state={view.state} className="rounded-lg border border-orange px-3 py-2.5 text-sm">
      <div className="font-semibold text-orange">{view.title}</div>
      {view.body ? (
        // S8d-full order: title, body, next step, then the verbatim detail line.
        <>
          <div className="mt-1 text-sm text-text-primary">{view.body}</div>
          {view.hint && <div className="mt-1 text-sm text-text-primary">{view.hint}</div>}
          {view.detail && <div className="mt-1 break-words font-code text-xs text-text-muted">{view.detail}</div>}
        </>
      ) : (
        <>
          {view.detail && <div className="mt-1 break-words font-code text-xs text-text-muted">{view.detail}</div>}
          {view.hint && <div className="mt-1 text-xs text-text-primary">{view.hint}</div>}
        </>
      )}
      {children}
    </div>
  );
}

/** The page may have changed since the capture (scrolled or re-rendered). */
const PAGE_CHANGED_TEXT = "The page may have changed since this capture. Rescan for a fresh one.";
const PAGE_CHANGED_ANNOUNCE = "The page may have changed. Rescan for a fresh capture.";

/**
 * V4, advisory only: picking, Add and dragging all keep working on the
 * capture as it is; only Rescan refreshes it (and clears this note).
 */
function PageChangedNote({ className = "", onRescan }: { className?: string; onRescan: () => void }) {
  return (
    <div role="note" data-state="V4" className={"flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-sm text-text-muted " + className}>
      <span>{PAGE_CHANGED_TEXT}</span>
      <button type="button" className={BTN + " ml-auto min-h-8"} onClick={onRescan}>
        Rescan
      </button>
    </div>
  );
}

type Scan =
  | { status: "scanning" }
  | { status: "ready"; data: PickCapture }
  | { status: "error"; view: ErrorView };

interface Hover {
  path: Rect[];
  cur: number;
  point: { x: number; y: number };
}
interface Picked {
  result: PickResult;
  path: Rect[];
  /** The clicked doc point (null for Parent/Child steps and list picks). */
  point: { x: number; y: number } | null;
  /** List picks (verify-only, §3c): the card's "Not verified (…)" caption, or null when verified. */
  listCaption?: string | null;
}
type CaptureKind = "element" | "page" | "full";
type ListOption = Extract<ListItem, { kind: "option" }>;

// ---- Element list (spec v3.5.2 §3c): virtualised single-select listbox -------
const ROW_H = 44; // ≥44px touch targets
const SECTION_H = 32;
const OVERSCAN = 6;
/** Rows before the first layout (and in DOMs with no layout): about one screenful. */
const FALLBACK_LIST_H = 600;
const optionId = (i: number) => `selector-picker-opt-${i}`;

function ElementList({
  model,
  listRef,
  pickedI,
  selectors,
  disabled,
  onPick,
  onNeedSelectors,
  onPreviewChange,
  resetKey,
  desktop,
  onExitToFilter,
  filteredEmpty,
}: {
  model: ListModel;
  listRef: React.RefObject<HTMLDivElement | null>;
  pickedI: number | null;
  selectors: ReadonlyMap<number, string>;
  /** V4: picks are off until Rescan; moving through the rows still works. */
  disabled: boolean;
  onPick: (item: ListOption) => void;
  onNeedSelectors: (is: number[]) => void;
  /** §3d: the row the preview pane shows (hovered row wins), or null before the user reaches the list. */
  onPreviewChange: (i: number | null) => void;
  /** §3e Clear: each change moves the active row to the first row, scrolls to the top and drops the preview. */
  resetKey: number;
  /** §3i.2.1: the sheet gives the listbox a 176px floor; desktop stays min-h-0. */
  desktop: boolean;
  /** §3j.4: ArrowUp from the first row returns focus to the filter input. */
  onExitToFilter?: () => void;
  /** §3j.3: the filter is active and nothing matches - the copy and its buttons render inside the listbox. */
  filteredEmpty?: { query: string; onClear: () => void; onShowAll: () => void };
}) {
  const { items, options } = model;
  const tops = useMemo(() => {
    const out: number[] = [];
    let y = 0;
    for (const it of items) {
      out.push(y);
      y += it.kind === "section" ? SECTION_H : ROW_H;
    }
    out.push(y);
    return out;
  }, [items]);
  const itemIndexOf = useMemo(() => {
    const m = new Map<number, number>();
    items.forEach((it, k) => {
      if (it.kind === "option") m.set(it.i, k);
    });
    return m;
  }, [items]);
  const optionIndexOf = useMemo(() => new Map(options.map((o, k) => [o.i, k])), [options]);
  const [active, setActive] = useState(() => (pickedI !== null && optionIndexOf.has(pickedI) ? optionIndexOf.get(pickedI)! : 0));
  const [win, setWin] = useState({ top: 0, height: 0 });
  const typed = useRef({ text: "", at: 0 });
  /** §3j.3: the active row's element index, so a filter change keeps it by identity. */
  const wantedI = useRef<number | null>(null);
  const [engaged, setEngaged] = useState(false);
  const [hoverI, setHoverI] = useState<number | null>(null);
  // Clear focuses the listbox right after resetting it; that focus must not bring the preview back.
  const skipFocusEngage = useRef(false);
  // The reset runs when resetKey CHANGES, never on mount. Keyed on the value
  // (not a first-run flag), so an effect re-run with the same key (StrictMode's
  // dev double-invoke) is a no-op instead of a reset of the fresh list.
  const resetKeyAt = useRef(resetKey);
  useEffect(() => {
    if (resetKeyAt.current === resetKey) return;
    resetKeyAt.current = resetKey;
    setActive(0);
    setEngaged(false);
    setHoverI(null);
    skipFocusEngage.current = true;
    const el = listRef.current;
    if (el) el.scrollTop = 0;
    setWin((w) => ({ ...w, top: 0 }));
  }, [resetKey]);

  const activeOpt = options[Math.min(active, options.length - 1)] ?? null;
  const previewI = hoverI ?? (engaged && activeOpt ? activeOpt.i : null);
  useEffect(() => onPreviewChange(previewI), [previewI]);

  const reveal = (optIndex: number) => {
    const el = listRef.current;
    const opt = options[optIndex];
    if (!el || !opt) return;
    const k = itemIndexOf.get(opt.i)!;
    // Keep a section header visible above its first row.
    const prev = items[k - 1];
    const top = prev?.kind === "section" ? tops[k - 1]! : tops[k]!;
    const bottom = tops[k + 1]!;
    const h = el.clientHeight || FALLBACK_LIST_H;
    const next = top < el.scrollTop ? top : bottom > el.scrollTop + h ? bottom - h : el.scrollTop;
    if (next !== el.scrollTop) {
      el.scrollTop = next;
      setWin({ top: next, height: el.clientHeight });
    }
  };
  const moveTo = (optIndex: number) => {
    if (!options.length) return;
    const k = Math.max(0, Math.min(options.length - 1, optIndex));
    wantedI.current = options[k]!.i;
    setActive(k);
    reveal(k);
  };

  // A new pick (here, on the screenshot, or Parent/Child) becomes the active row.
  useEffect(() => {
    if (pickedI === null) return;
    const k = optionIndexOf.get(pickedI);
    if (k !== undefined) {
      moveTo(k);
      setEngaged(true);
    }
  }, [pickedI, optionIndexOf]);
  // New rows (rescan, Show all): keep the index in range.
  useEffect(() => {
    if (active >= options.length) setActive(Math.max(0, options.length - 1));
  }, [options.length]);

  // §3j.3: the filter rebuilds the rows. Keep the active row if it survives (by
  // identity, not index), else fall to the first surviving row; a locked pick that
  // comes back (filter cleared) becomes active again. The pick itself is never cleared.
  useEffect(() => {
    if (!options.length) return;
    const wanted = wantedI.current;
    const at = wanted === null ? undefined : optionIndexOf.get(wanted);
    if (at !== undefined) {
      if (at !== active) {
        setActive(at);
        reveal(at);
      }
      return;
    }
    const pick = pickedI === null ? undefined : optionIndexOf.get(pickedI);
    moveTo(pick ?? 0);
  }, [options]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const sync = () => setWin({ top: el.scrollTop, height: el.clientHeight });
    sync();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  // The rendered window (+ overscan) and the active row, always rendered for aria-activedescendant.
  const height = win.height || FALLBACK_LIST_H;
  let first = 0;
  while (first < items.length && tops[first + 1]! <= win.top) first++;
  let last = first;
  while (last < items.length && tops[last]! < win.top + height) last++;
  const from = Math.max(0, first - OVERSCAN);
  const to = Math.min(items.length, last + OVERSCAN);
  const shown: number[] = [];
  for (let k = from; k < to; k++) shown.push(k);
  const activeK = activeOpt ? itemIndexOf.get(activeOpt.i) : undefined;
  if (activeK !== undefined && (activeK < from || activeK >= to)) {
    shown.push(activeK);
    shown.sort((a, b) => a - b);
  }

  // Q-b: one batch selector request for the visible rows (no verify), after scrolling settles.
  const visibleKey = shown.join(",");
  useEffect(() => {
    const is = shown.map((k) => items[k]!).filter((it): it is ListOption => it.kind === "option" && !selectors.has(it.i)).map((it) => it.i);
    if (!is.length) return;
    const t = setTimeout(() => onNeedSelectors(is), 120);
    return () => clearTimeout(t);
  }, [visibleKey, items]);

  // Segments: contiguous rendered items of one section; a full-capture section is an ARIA group.
  const segments: { section: ListItem["section"] | null; ks: number[] }[] = [];
  for (const k of shown) {
    const it = items[k]!;
    const section = it.section ?? null;
    const seg = segments[segments.length - 1];
    const prevK = seg?.ks[seg.ks.length - 1];
    if (seg && prevK === k - 1 && seg.section === section) seg.ks.push(k);
    else segments.push({ section, ks: [k] });
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const page = Math.max(1, Math.floor((listRef.current?.clientHeight || FALLBACK_LIST_H) / ROW_H) - 1);
    const keys: Record<string, () => void> = {
      ArrowDown: () => moveTo(active + 1),
      ArrowUp: () => {
        if (active <= 0) onExitToFilter?.();
        else moveTo(active - 1);
      },
      Home: () => moveTo(0),
      End: () => moveTo(options.length - 1),
      PageDown: () => moveTo(active + page),
      PageUp: () => moveTo(active - page),
      Enter: () => {
        if (activeOpt && !disabled) onPick(activeOpt);
      },
    };
    const act = keys[e.key];
    if (act) {
      e.preventDefault();
      act();
      return;
    }
    if (e.key.length === 1 && e.key !== " ") {
      // APG type-ahead on the name; the buffer clears after half a second.
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 500 ? typed.current.text : "") + e.key, at: now };
      e.preventDefault();
      moveTo(typeAhead(options, active, typed.current.text));
    }
  };

  return (
    <div
      ref={listRef}
      role="listbox"
      id="selector-picker-listbox"
      tabIndex={0}
      aria-label="Elements on the page"
      aria-activedescendant={activeOpt ? optionId(activeOpt.i) : undefined}
      aria-describedby="selector-picker-hint"
      data-picker-list=""
      onKeyDown={(e) => {
        setEngaged(true);
        onKeyDown(e);
      }}
      onFocus={() => {
        if (skipFocusEngage.current) skipFocusEngage.current = false;
        else setEngaged(true);
      }}
      onMouseLeave={() => setHoverI(null)}
      onScroll={(e) => setWin({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      className={
        "group/list relative overflow-auto overscroll-contain rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
        // §3i.2 rule 10: the list wins the flex split - flex 1 1 auto against the
        // preview's 0 1 120px, so the preview shrinks first. Desktop keeps flex-auto/min-h-0.
        (desktop ? "flex-auto min-h-0 " : "min-h-[176px] grow shrink basis-auto ") +
        (disabled ? "opacity-60" : "")
      }
    >
      {filteredEmpty && (
        <div data-list-empty="" className="flex flex-wrap items-center gap-2 p-3 text-sm text-text-muted">
          <span>No elements match "{filteredEmpty.query}".</span>
          <button type="button" className={BTN + " min-h-9"} onClick={filteredEmpty.onClear}>
            Clear filter
          </button>
          <button type="button" className={BTN + " min-h-9"} onClick={filteredEmpty.onShowAll}>
            Show all elements
          </button>
        </div>
      )}
      <div className="relative" style={{ height: tops[items.length] }}>
        {segments.map((seg) => (
          <div
            key={seg.ks[0]}
            role={seg.section ? "group" : "none"}
            aria-label={seg.section ? SECTION_LABEL[seg.section] : undefined}
            className="absolute inset-x-0"
            style={{ top: tops[seg.ks[0]!] }}
          >
            {seg.ks.map((k) => {
              const it = items[k]!;
              if (it.kind === "section") {
                return (
                  <div key={`s-${it.section}`} aria-hidden="true" data-list-section={it.section} className="flex h-8 items-center border-t border-border bg-shell/50 px-3 font-code text-[11px] font-semibold text-text-muted">
                    {it.label}
                  </div>
                );
              }
              const sel = selectors.get(it.i);
              const isPicked = it.i === pickedI;
              const isActive = it === activeOpt;
              return (
                <div
                  key={it.i}
                  id={optionId(it.i)}
                  role="option"
                  aria-selected={isPicked}
                  aria-setsize={options.length}
                  aria-posinset={optionIndexOf.get(it.i)! + 1}
                  aria-label={optionName(it)}
                  aria-disabled={disabled || undefined}
                  data-list-row={it.i}
                  data-active={isActive || undefined}
                  onMouseEnter={() => setHoverI(it.i)}
                  onClick={() => {
                    moveTo(optionIndexOf.get(it.i)!);
                    if (!disabled) onPick(it);
                  }}
                  className={
                    "grid h-11 cursor-pointer grid-cols-[minmax(0,7rem)_minmax(0,1fr)_minmax(0,auto)] items-center gap-2 border-t border-border px-3 font-code text-xs " +
                    (it.group ? "bg-shell font-semibold " : "") +
                    (isPicked ? "bg-teal-soft shadow-[inset_3px_0_0_var(--color-accent-collaboration)] " : "") +
                    (isActive ? "group-focus-visible/list:outline-2 group-focus-visible/list:-outline-offset-2 group-focus-visible/list:outline-accent-collaboration " : "") +
                    (disabled ? "cursor-not-allowed" : "hover:bg-border/20")
                  }
                >
                  <span className={"truncate text-text-muted " + (it.indent ? "pl-3" : "")}>{roleLabel(it.node)}</span>
                  <span className={"truncate " + (it.name === NO_NAME ? "text-text-muted" : "text-text-primary")}>
                    {it.name}
                    {isPicked && <span aria-hidden="true" className="ml-1 text-accent-collaboration">✓</span>}
                  </span>
                  <span className="truncate text-right text-text-muted" data-list-right="">
                    {sel ? (
                      <>
                        {/* Content-only kinds (unresolved >>> today, @ref) are marked, not styled as measurable. */}
                        {classify(sel) !== "css" && <span aria-hidden="true">◌ </span>}
                        {sel}
                      </>
                    ) : (
                      tagLabel(it.node[6], { w: it.node[3], h: it.node[4] })
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * §3d preview pane: a decorative crop of the SAME capture <img> for one row
 * (CSS transform in an overflow-hidden box: no canvas, no per-row bitmaps).
 * aria-hidden, never focusable, no live region: the option name stays the semantics.
 */
function ListPreview({ capture, url, node, sheet, dimmed }: { capture: CaptureMeta; url: string; node: PickNode | null; sheet: boolean; dimmed: boolean }) {
  // §3i.2.2: the sheet strip is a fixed 120px, so the pane is scaled to fit inside
  // the strip it is actually in (never cut). Desktop keeps its fixed box.
  const box = sheet ? PREVIEW_BOX.sheet : PREVIEW_BOX.dialog;
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [stripH, setStripH] = useState(0);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!sheet || !el) return;
    const measure = () => setStripH(el.clientHeight);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [sheet]);
  const fit = sheet && stripH > 0 ? Math.min(1, (stripH - 8) / box.h) : 1; // 8 = the strip's p-1, twice
  const pane = { w: Math.round(box.w * fit), h: Math.round(box.h * fit) };
  const [loaded, setLoaded] = useState<{ url: string; ok: boolean } | null>(null);
  const image = captureImageSize(capture);
  const crop = node ? previewCrop({ x: node[1], y: node[2], w: node[3], h: node[4] }, capture, image, pane) : null;
  const ready = loaded?.url === url && loaded.ok;
  const strip = capture.mode === "full" && node && crop?.kind === "crop" ? locationStrip({ y: node[2], h: node[4] }, capture) : null;
  const state = !node ? "none" : crop!.kind === "crop" ? (ready ? "crop" : "loading") : crop!.kind;
  const text = state === "none" ? PREVIEW_TEXT.none : state === "nosize" ? PREVIEW_TEXT.nosize : state === "outside" ? (capture.mode === "full" ? PREVIEW_TEXT.missing : PREVIEW_TEXT.outside) : null;
  return (
    <div
      ref={stripRef}
      aria-hidden="true"
      data-list-preview=""
      data-preview-state={state}
      className={
        "relative overflow-hidden rounded-lg border border-border bg-shell " +
        (sheet ? "sticky top-0 z-[1] flex h-[120px] min-h-[72px] w-full shrink-0 basis-auto items-center justify-center p-1" : "sticky top-0 flex h-[176px] w-[264px] shrink-0 items-center justify-center self-start px-1 py-2") +
        (dimmed ? " opacity-60" : "")
      }
    >
      <div className="relative overflow-hidden" style={{ width: pane.w, height: pane.h }}>
        {/* Always mounted while a crop is possible, so the decoded capture is reused and onLoad fires once. */}
        {crop?.kind === "crop" && (
          <img
            src={url}
            alt=""
            draggable={false}
            onLoad={() => setLoaded({ url, ok: true })}
            onError={() => setLoaded({ url, ok: false })}
            data-preview-img=""
            className={"pointer-events-none absolute left-0 top-0 max-w-none origin-top-left " + (ready ? "" : "invisible")}
            style={{ width: image.w, height: image.h, transform: `translate(${crop.tx}px, ${crop.ty}px) scale(${crop.scale})` }}
          />
        )}
        {state === "crop" && crop?.kind === "crop" && (
          <div
            data-preview-box=""
            data-preview-clipped={(["top", "right", "bottom", "left"] as const).filter((side) => crop.clipped[side]).join(",") || undefined}
            className="pointer-events-none absolute rounded-sm border-2 border-accent-collaboration shadow-[0_0_0_3px_var(--color-surface),0_0_0_9999px_rgb(0_0_0/0.25)]"
            style={{
              left: crop.box.left,
              top: crop.box.top,
              width: crop.box.width,
              height: crop.box.height,
              borderStyle: (["top", "right", "bottom", "left"] as const).map((side) => (crop.clipped[side] ? "dashed" : "solid")).join(" "),
            }}
          />
        )}
        {state === "loading" && <div data-preview-skeleton="" className="absolute inset-0 bg-shell motion-safe:animate-pulse" />}
        {text && <div className="absolute inset-0 flex items-center justify-center px-3 text-center text-xs text-text-muted">{text}</div>}
      </div>
      {strip && ready && (
        <div data-preview-strip="" className="absolute bottom-1 right-1 top-1 w-5 overflow-hidden rounded-sm border border-border bg-surface">
          <img src={url} alt="" draggable={false} className="pointer-events-none absolute inset-y-0 left-1/2 h-full w-auto max-w-none -translate-x-1/2" />
          <div data-preview-strip-viewport="" className="absolute inset-x-0 border border-text-muted" style={{ top: `${strip.viewport.top}%`, height: `${strip.viewport.height}%` }} />
          <div data-preview-strip-tick="" className="absolute inset-x-0 h-0.5 -translate-y-1/2 bg-accent-collaboration" style={{ top: `${strip.tick}%` }} />
        </div>
      )}
    </div>
  );
}

export default function SelectorPicker({
  onClose,
  onAppend,
  liveCountDebounceMs = LIVE_COUNT_DEBOUNCE_MS,
  onReady,
}: {
  /** Esc / ✕ / backdrop: close without appending (focus returns to 🎯). */
  onClose: () => void;
  /**
   * Add to message: append this exact text to the chat input, then close.
   * `notice` replaces the default confirmation (the dialog's own live region is gone by then).
   */
  onAppend: (text: string, what: "selector" | "image", notice?: string) => void;
  /** §3a.1 D2: idle delay before the live count probe. Tests shorten it; 400ms in the app. */
  liveCountDebounceMs?: number;
  /**
   * E5c: hands the picker's own reset to the caller. Clear is not reachable while the
   * editor is open (the editor owns the screen), but a programmatic clear still
   * discards the editor without a confirm and resets everything.
   */
  onReady?: (api: { clearAll: () => void }) => void;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const [scan, setScan] = useState<Scan>({ status: "scanning" });
  /** Advisory: the page may have changed since the capture. It never blocks picking; Rescan clears it. */
  const [pageChanged, setPageChanged] = useState(false);
  const [browserDown, setBrowserDown] = useState(false);
  const [hover, setHover] = useState<Hover | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickMiss, setPickMiss] = useState<string | null>(null);
  const [pickError, setPickError] = useState<ErrorView | null>(null);
  const [field, setField] = useState("");
  const [count, setCount] = useState<{ selector: string; n: number } | null>(null);
  // §3a.2 (OQ-25): the advisory rects for the field text, from the same probe
  // answer as `count`; cleared exactly like it and honoured only for that text.
  const [rects, setRects] = useState<{ selector: string; list: ShadowRect[]; first?: ScanRow } | null>(null);
  const [checking, setChecking] = useState(false);
  // §3a.1 (OQ-24): the live count while typing. `liveChecking` is its own flag so
  // the advisory note never disables Add; `liveCountSeq` drops stale responses.
  const [liveChecking, setLiveChecking] = useState(false);
  const liveCountSeq = useRef(0);
  const [attachContext, setAttachContext] = useState(readAttach);
  const [attaching, setAttaching] = useState(false);
  /**
   * The Desktop capture open in the editor, and the marks it saved. Desktop
   * reuses the page tab's editor (`editing`) but keeps the capture here, because
   * the page result box that Done rewrites is not what a desktop capture is.
   */
  const [deskEdit, setDeskEdit] = useState<{ data: CaptureData } | null>(null);
  const [deskEditMarks, setDeskEditMarks] = useState<EditMarks>({ marks: [] });
  /**
   * The window a Space capture was edited from, so Done appends the window
   * message (the CLI cannot re-capture it) instead of the display one.
   */
  const [deskEditWindow, setDeskEditWindow] = useState<{ display: number; space: number; app: string } | null>(null);
  /** The Edit button's own "Capturing…" while its capture runs. */
  const [deskEditingCapture, setDeskEditingCapture] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState<CaptureKind | null>(null);
  const [result, setResult] = useState<{ data: CaptureData; kind: CaptureKind; selector?: string; caption?: string } | null>(null);
  // §3h: the sticky Edit chip and what the editor is working on.
  const [editOn, setEditOn] = useState(readEdit);
  const editOnRef = useRef(editOn);
  editOnRef.current = editOn;
  const [editing, setEditing] = useState<{ data: CaptureData; kind: CaptureKind; selector?: string } | null>(null);
  const [editedMarks, setEditedMarks] = useState<EditMarks>({ marks: [] });
  /** True while the desktop editor is open: the live preview pauses, and resumes on close. */
  const deskEditing = editing !== null && deskEdit !== null;
  // §3c/D8: for a shown result that came from the editor, the ORIGINAL capture
  // and the marks, so Edit again reopens on the original, not the flattened upload.
  const [editSource, setEditSource] = useState<{ data: CaptureData; marks: EditMarks } | null>(null);
  const [captureError, setCaptureError] = useState<ErrorView | null>(null);
  const [aim, setAim] = useState<{ x: number; y: number } | null>(null);
  const [view, setView] = useState({ w: 0, h: 0, nw: 0, nh: 0 });
  const [live, setLive] = useState("");
  const [alert, setAlert] = useState("");
  const [recent] = useState(readRecent);
  // Preview zoom (1 = fit to width) and pan state (OQ-11 interim, client-side only).
  const [zoom, setZoom] = useState(1);
  const [panning, setPanning] = useState(false);
  const zoomRef = useRef(1);
  const pendingScroll = useRef<{ x: number; y: number } | null>(null);
  const scanModeRef = useRef<"page" | "full">("page");
  const drag = useRef<{ id: number; x: number; y: number; sl: number; st: number; panning: boolean } | null>(null);
  const suppressClick = useRef(false);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number; mid: { x: number; y: number }; scroll: { x: number; y: number } } | null>(null);
  // Element list (§3c).
  const [tab, setTab] = useState<"page" | "list" | "desktop">("page");
  const [showAll, setShowAll] = useState(false);
  // §3j: the element-list filter. `filterText` is what the input shows; `filterQuery`
  // is the debounced value, deferred so typing never waits on the list rebuild.
  const [filterText, setFilterText] = useState("");
  const [filterQuery, setFilterQuery] = useState("");
  const deferredQuery = useDeferredValue(filterQuery);
  const filterTerms = useMemo(() => queryTerms(deferredQuery), [deferredQuery]);
  const filterActive = filterTerms.length > 0;
  const filterRef = useRef<HTMLInputElement>(null);
  const [selectors, setSelectors] = useState<ReadonlyMap<number, string>>(() => new Map());
  const rankPending = useRef(new Set<number>());
  const listAnnounced = useRef("");
  const focusListNext = useRef(false);
  const revealPick = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  // §3e: the dashed outline under the pointer while a pick is locked, and the Clear counter.
  const [ghost, setGhost] = useState<Rect | null>(null);
  const [clearSeq, setClearSeq] = useState(0);
  // §3h browser tab selector: the list, the pin (session-only, OQ-T1), and the
  // capture's tab identity. Switching NEVER rescans: `tabStale` drives the T4 banner.
  const [tabRows, setTabRows] = useState<TabRow[]>([]);
  const [tabsLoaded, setTabsLoaded] = useState(false);
  const [focusedUrl, setFocusedUrl] = useState<string | null>(null);
  const [tabPin, setTabPin] = useState<TabPin | null>(null);
  const [tabOpen, setTabOpen] = useState(false);
  // Read by the dialog's document Escape (T15): an open list closes first.
  const tabOpenRef = useRef(tabOpen);
  tabOpenRef.current = tabOpen;
  const [tabError, setTabError] = useState<{ title: string; detail: string } | null>(null);
  const [tabStale, setTabStale] = useState(false);
  // The tab the loaded capture came from (index + fragment, chosen or not): it
  // goes with every request about that capture, and names it in the T4 banner.
  const [capturePin, setCapturePin] = useState<TabPin | null>(null);
  // The tab the server says the capture really came from (the pin, else the
  // focused tab it read). Beats the pin and the pageUrl match, so `--tab N` is right
  // even when the tab list was never loaded in this view.
  const [captureTabIndex, setCaptureTabIndex] = useState<number | null>(null);
  // Why the typed text could not be checked on the captured tab (another tab is
  // in front, or that tab is gone). It belongs to the text, like the count.
  const [refusal, setRefusal] = useState<ErrorView | null>(null);
  // The captured tab is behind another one: Rescan brings it back even when no
  // tab was ever chosen (it would follow the front tab otherwise).
  const tabAway = useRef(false);
  const tabTriggerRef = useRef<HTMLButtonElement>(null);
  // §3d: the previewed row, coalesced to one update per animation frame.
  const [previewI, setPreviewI] = useState<number | null>(null);
  const previewNext = useRef<number | null>(null);
  const previewFrame = useRef<number | null>(null);
  const queuePreview = (i: number | null) => {
    previewNext.current = i;
    if (previewFrame.current !== null) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f: FrameRequestCallback) => setTimeout(() => f(0), 16) as unknown as number;
    previewFrame.current = raf(() => {
      previewFrame.current = null;
      // Read when the frame fires, not when it is queued: a child may queue one
      // during a remount before this picker's own effect re-arms `mounted`.
      if (!mounted.current) return; // a frame left over after unmount sets no state
      setPreviewI(previewNext.current);
    });
  };

  const dialogRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const tagRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef<HTMLDivElement>(null);
  const scanSeq = useRef(0);
  // The capture and the tab list in flight: a newer call, or the picker's
  // unmount (StrictMode's dev remount included), aborts them, so opening the
  // picker never sends a second capture whose result is thrown away.
  const scanAbort = useRef<AbortController | null>(null);
  const tabsAbort = useRef<AbortController | null>(null);
  // S3e: every other see call in flight, by kind. A newer call of the same kind
  // aborts the older (except "rank": its batches are for different rows and all
  // stand until a Rescan); start-overs abort theirs (Rescan: rank; reset: count
  // and capture; a keystroke: rect) and the unmount aborts all. An aborted
  // result is dropped silently; the sequence guards stay as the backstop.
  const flights = useRef(new Map<FlightKind, Set<AbortController>>());
  // S7: this picker's name for the server: a newer request of the same kind
  // supersedes the older one there too (see SEE_FLIGHT_HEADER). Per mount;
  // not crypto.randomUUID, which a plain-http LAN page does not have.
  const pickerId = useRef("");
  if (!pickerId.current) pickerId.current = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  // Numbered: requests can reach the server out of order, and the newest must win.
  const flightNumber = useRef(0);
  const flightName = (kind: string) => `${pickerId.current}:${kind}:${++flightNumber.current}`;
  const abortFlights = (kinds?: readonly FlightKind[]) => {
    for (const [kind, set] of flights.current) {
      if (kinds && !kinds.includes(kind)) continue;
      for (const c of set) c.abort();
      set.clear();
    }
  };
  /** A controller for one call of `kind`; supersedes the kind's older calls unless it is "rank". */
  const startFlight = (kind: FlightKind) => {
    if (kind !== "rank") abortFlights([kind]);
    let set = flights.current.get(kind);
    if (!set) flights.current.set(kind, (set = new Set()));
    const c = new AbortController();
    set.add(c);
    return c;
  };
  /** post() through the registry: the call is tracked until it settles. */
  const send = async <T,>(kind: FlightKind, url: string, body: unknown): Promise<ApiResult<T>> => {
    const c = startFlight(kind);
    try {
      // Only kinds that supersede (not "rank") and reach the gated CDP routes.
      return await post<T>(url, body, c.signal, SERVER_SUPERSEDED.has(kind) ? flightName(kind) : undefined);
    } finally {
      flights.current.get(kind)?.delete(c);
    }
  };
  /** `body` naming the tab the shown capture came from: the server answers for that tab only. */
  const onCapturedTab = (body: object | null) => (capture && capturePin ? { ...body, tab: capturePin } : body);
  /**
   * A reply about the captured tab: remembers whether it is behind another tab,
   * and returns the view of a refusal (not in front / gone), else null.
   */
  const tabRefusal = (r: ApiResult<unknown>): ErrorView | null => {
    if (r.success) tabAway.current = false;
    if (r.success || (r.code !== TAB_NOT_FRONT && r.code !== "tab-gone" && r.code !== "no-page")) return null;
    tabAway.current = r.code === TAB_NOT_FRONT;
    const v = errorView(r.code, r.error);
    // Another tab was chosen since: Rescan goes there, so do not promise this one.
    if (tabAway.current && tabPin && tabPin.index !== capturePin?.index) delete v.hint;
    return v;
  };
  const pickSeq = useRef(0);
  // Bumped by every start-over (Rescan, Clear, field edit, close): a count check or
  // capture still in flight from before must not append or show its result (P3).
  // A field edit additionally drops the locked pick (onFieldChange), so the
  // preview goes back to hover aiming instead of stepping the old ancestry.
  const resetSeq = useRef(0);
  // OQ-21: the context append in flight (compose + upload); every start-over aborts it, so no orphan upload.
  const appendAbort = useRef<{ controller: AbortController; id: string } | null>(null);
  const mounted = useRef(true);
  // The idle debounce is reshow-hooks' useDebounce; its cancel() is what
  // cancelLiveCount() calls. The selector text is passed in at call time, so a
  // keystroke in the same render never probes with the previous callback.
  const probe = useDebounce(async (text: string) => {
    const seq = liveCountSeq.current;
    setLiveChecking(true);
    const r = await send<Lookup>("rect", "/my/api/see/rect", onCapturedTab({ selector: text }));
    if (seq !== liveCountSeq.current || !mounted.current || wasAborted(r)) return; // old text: dropped, never applied
    setLiveChecking(false);
    if (r.success) {
      tabAway.current = false;
      setCount({ selector: text, n: r.data.count });
      setRects({ selector: text, list: r.data.rects ?? [], first: r.data.first });
      return;
    }
    // Nothing was checked: say so, never "No element matches".
    const refused = tabRefusal(r);
    if (refused) {
      setRefusal(refused);
      announce(viewText(refused));
      return;
    }
    // D4: silent failures. Unreachable flips the P2 badge; invalid/server
    // errors show nothing new while typing (Add reports them).
    if (r.code === "unreachable") setBrowserDown(true);
  }, liveCountDebounceMs);
  const resetFlight = () => {
    resetSeq.current++;
    appendAbort.current?.controller.abort();
    abortFlights(["count", "capture"]);
  };
  /** §3a.1 D2 / §3a.2: every keystroke/reset cancels the pending probe and drops any in-flight one. */
  const cancelLiveCount = () => {
    liveCountSeq.current++;
    probe.cancel();
    abortFlights(["rect"]);
    // §3a.2 D2: the advisory rects belong to the old text exactly like the count.
    setRects(null);
    setRefusal(null);
  };
  const hoverRef = useRef<Hover | null>(null);
  hoverRef.current = hover;
  const pointerType = useRef<string>("mouse");
  const touch = useRef<{ id: number; sx: number; sy: number; x: number; y: number; holding: boolean; moved: boolean; panning: boolean; sl: number; st: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // The keydown effect is mounted once; it reads the open editor from here.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // The open editor's requestCancel, so a backdrop press or the X runs its
  // discard prompt instead of closing the dialog and dropping the marks.
  const editorCancelRef = useRef<(() => void) | null>(null);
  /** Leave the editor and drop its working marks. */
  const closeEditor = () => {
    setEditing(null);
    setEditedMarks({ marks: [] });
    setDeskEdit(null);
    setDeskEditMarks({ marks: [] });
    setDeskEditWindow(null);
  };
  // T28: the editor's unmount drops focus to BODY. Once the picker's own
  // controls are back, hand focus to the Edit control (else the first control),
  // unless something inside the dialog already took it.
  const wasEditingRef = useRef(false);
  useEffect(() => {
    const was = wasEditingRef.current;
    wasEditingRef.current = !!editing;
    if (!was || editing) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const active = document.activeElement;
    if (active && active !== document.body && dialog.contains(active)) return;
    const edit = dialog.querySelector<HTMLInputElement>("[data-picker-edit]");
    // T31b: only a control that really takes focus (the first match may be hidden on this view).
    if (!(edit && !edit.disabled && focusInOrder([edit]))) focusInOrder(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
  }, [editing]);
  /** The backdrop and the X: the open editor's discard prompt, else close the dialog. */
  const requestClose = () => (editing && editorCancelRef.current ? editorCancelRef.current() : onClose());

  // ---- Desktop source (Phase B, read-only) ----------------------------------
  // The stream opens only while the Desktop tab is shown AND mounted, so the
  // privacy warning (rendered above the preview) is always on screen before the
  // first capture. Stop is a user intent: it closes the stream and does not reconnect.
  const [desk, setDesk] = useState(initialDesktopState);
  const deskClose = useRef<(() => void) | null>(null);
  const deskStop = () => {
    deskClose.current?.();
    deskClose.current = null;
    setDesk((s) => desktopReducer(s, { type: "stop" }));
  };
  /** The applied capture region in points; null is full screen (no ?region=). Survives Stop/Start. */
  const [deskRegion, setDeskRegion] = useState<Region | null>(null);
  const deskRegionRef = useRef<Region | null>(null);
  /** The "Capture screen" menu's data: null until listed (or when the server cannot list). */
  const [deskSources, setDeskSources] = useState<SpaceSources | null>(null);
  const deskMenu = useMemo(() => (deskSources ? captureMenu(deskSources.displays, deskSources.permissions) : null), [deskSources]);
  /** The chosen menu value; the main display's whole screen by default. */
  const [deskValue, setDeskValue] = useState(String(MAIN_DISPLAY));
  const deskValueRef = useRef(String(MAIN_DISPLAY));
  /** The chosen display (screencapture -D N); the main display by default. */
  const [deskDisplay, setDeskDisplay] = useState(MAIN_DISPLAY);
  const deskDisplayRef = useRef(MAIN_DISPLAY);
  /** The chosen Space, whose windows are listed and captured without switching; null is the display as it is now. */
  const [deskSpace, setDeskSpace] = useState<number | null>(null);
  const deskSpaceRef = useRef<number | null>(null);
  /** A window captured from another Space (no switch); it replaces the preview and Add attaches it. */
  const [deskShot, setDeskShot] = useState<SpaceShot | null>(null);
  /** The chosen Space's windows (no switch): loading, the list, or why they cannot be listed. */
  const [deskWindows, setDeskWindows] = useState<
    | { status: "loading"; space: number }
    | { status: "ready"; space: number; windows: SpaceWindow[] }
    | { status: "unavailable"; space: number; error: string }
    | null
  >(null);
  /** The window "Capture … again" repeats. */
  const deskRetry = useRef<(() => void) | null>(null);
  const deskMenuRef = useRef<HTMLSelectElement | null>(null);
  const deskImgRef = useRef<HTMLImageElement | null>(null);
  const deskViewRef = useRef<HTMLDivElement | null>(null);
  const deskStart = (regionChanged = false) => {
    deskClose.current?.();
    setDesk((s) => desktopReducer(s, { type: "start", regionChanged }));
    deskClose.current = connectSseStream(
      desktopStreamUrl(deskRegionRef.current, deskDisplayRef.current),
      {
        onOpen: () => setDesk((s) => desktopReducer(s, { type: "open" })),
        onMessage: (data) => {
          const event = parseDesktopEvent(data);
          if (!event) return;
          if (desktopEventEndsStream(event)) {
            deskClose.current?.();
            deskClose.current = null;
          }
          setDesk((s) => desktopReducer(s, event));
        },
        onHttpError: (error) => setDesk((s) => desktopReducer(s, desktopHttpError(error))),
        onDisconnect: () => setDesk((s) => desktopReducer(s, { type: "disconnect" })),
      },
    );
  };
  useEffect(() => {
    if (tab !== "desktop") {
      deskClose.current?.();
      deskClose.current = null;
      deskDrag.reset();
      return;
    }
    // Editing a desktop capture: the preview keeps its last frame but stops
    // streaming (the editor owns the screen); closing the editor resumes it.
    if (deskEditing) {
      deskClose.current?.();
      deskClose.current = null;
      return;
    }
    deskStart();
    // Listed once per open (read-only on the server): displays and Spaces rarely
    // change while the picker is up, and a Space capture re-reads them anyway.
    if (deskSources === null) {
      void fetch("/my/api/see/desktop/spaces")
        .then((r) => r.json())
        .catch(() => null)
        .then((reply) => {
          if (mounted.current) setDeskSources(parseSpacesReply(reply) ?? { displays: [], permissions: { screenRecording: null } });
        });
    }
    return () => {
      deskClose.current?.();
      deskClose.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, deskEditing]);
  /** A new region (null = full screen) restarts the stream; the old frame shows as stale until a new one arrives. */
  const applyDeskRegion = (next: Region | null) => {
    deskRegionRef.current = next;
    setDeskRegion(next);
    deskDrag.reset();
    announce(regionLabel(next));
    if (desk.status !== "unsupported") deskStart(true);
  };
  /**
   * Apply a menu option. Another display restarts the stream on it and drops
   * the region (it was relative to the old display). A
   * Space only changes what Add captures and which Space's windows are listed:
   * the live preview stays on the current Space.
   */
  const applyDeskOption = (option: CaptureOption) => {
    setDeskShot(null);
    setDeskWindows(null);
    deskValueRef.current = option.value;
    setDeskValue(option.value);
    deskSpaceRef.current = option.choice.space;
    setDeskSpace(option.choice.space);
    if (option.choice.display === deskDisplayRef.current) return;
    deskDisplayRef.current = option.choice.display;
    setDeskDisplay(option.choice.display);
    deskRegionRef.current = null;
    setDeskRegion(null);
    deskDrag.reset();
    if (desk.status !== "unsupported") deskStart(true);
  };
  /** Every option applies at once; another Space then lists its windows. */
  const chooseDeskOption = (value: string) => {
    // onInput and onChange both fire for one pick: act once.
    if (!deskMenu || value === deskValueRef.current) return;
    const option = findCaptureOption(deskMenu, value);
    if (!option || option.disabled) return;
    applyDeskOption(option);
    // Another Space: list its windows; the one picked is captured without switching.
    if (option.otherSpace) void loadDeskWindows();
  };
  const loadDeskWindows = async () => {
    const space = deskSpaceRef.current;
    const display = deskDisplayRef.current;
    if (space === null) return;
    setDeskWindows({ status: "loading", space });
    const flight = startFlight("desk-windows");
    const reply = await fetch("/my/api/see/desktop/windows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display, space }),
      signal: flight.signal,
    })
      .then((r) => r.json())
      .catch(() => null)
      .finally(() => flights.current.get("desk-windows")?.delete(flight));
    if (flight.signal.aborted || !mounted.current || deskSpaceRef.current !== space || deskDisplayRef.current !== display) return;
    const r = parseSpaceWindowsReply(reply);
    if (r?.success) setDeskWindows({ status: "ready", space, windows: r.windows });
    else setDeskWindows({ status: "unavailable", space, error: r?.error ?? "The window list could not be read." });
  };
  /** One window from the chosen Space, captured without switching the screen. */
  const captureDeskWindow = async (w: SpaceWindow) => {
    const space = deskSpaceRef.current;
    const display = deskDisplayRef.current;
    if (space === null) return;
    const label = windowLabel(w);
    deskRetry.current = () => void captureDeskWindow(w);
    setDeskShot({ status: "capturing", space, window: label });
    const r = await send<{ marker: string; path: string; url: string }>("desk-window-capture", "/my/api/see/desktop/window-capture", { window: w.id });
    if (wasAborted(r) || !mounted.current || deskSpaceRef.current !== space || deskDisplayRef.current !== display) return;
    const next: SpaceShot = r.success
      ? { status: "captured", space, display, path: r.data.path, url: r.data.url, window: label, app: w.app }
      : { status: "failed", space, error: r.error, window: label };
    setDeskShot(next);
    announce(spaceShotNote(next));
  };
  /** Why no region can be selected on the chosen display (its origin is unknown), or null. */
  const deskDisplayNote = displayRegionNote(deskSources?.displays ?? null, deskDisplay);
  // Dragging needs the server's measured geometry (never a guessed dpr) and a
  // current picture: a stale frame belongs to the previous region.
  /** A window captured from another Space replaces the live picture in the preview box. */
  const deskWindowShot = deskShot?.status === "captured" ? deskShot : null;
  const deskCanSelect = !!(desk.frame && desk.geometry.region && desk.geometry.pixels && !desk.stale && desk.status !== "unsupported" && !deskDisplayNote && !deskWindowShot);

  /**
   * One desktop capture through the route, appended like a selector (plan §3.5):
   * the image marker, then the command line that reproduces it. A failed capture
   * appends the line alone with DESKTOP_ATTACH_FAILED and leaves the stream's
   * state alone - the preview is still running, so Stop must keep reading Stop.
   */
  const appendDesktop = async () => {
    // The capture is of what the preview shows: the applied region, or the full screen.
    const region = deskRegionRef.current;
    const display = deskDisplayRef.current;
    const space = deskSpaceRef.current;
    // Another Space: Add attaches the window picked there (captured without
    // switching). Without one, the block goes alone with the reason: the
    // capture's own error, or that no window was picked yet (not a failure).
    if (space !== null) {
      if (deskShot?.status === "captured" && deskShot.space === space && deskShot.display === display) {
        onAppend(desktopWindowMessage(deskShot.display, space, deskShot.app, deskShot.path), "image");
      } else {
        onAppend(desktopMessage(region, display, space), "selector", deskShot?.status === "failed" ? deskShot.error : DESKTOP_PICK_WINDOW);
      }
      return;
    }
    setAttaching(true);
    const r = await send<{ marker: string; path: string; url: string }>("desk-capture", "/my/api/see/desktop/capture", desktopCaptureBody(region, display));
    // Aborted by a newer capture (it owns the busy flag now) or the unmount.
    if (wasAborted(r)) return;
    setAttaching(false);
    if (!mounted.current) return;
    if (r.success) onAppend(desktopMessage(region, display, null, r.data.path), "image");
    else onAppend(desktopMessage(region, display), "selector", DESKTOP_ATTACH_FAILED);
  };

  /**
   * Edit: capture what the preview shows (or the window picked on another
   * Space), then open the editor on it instead of appending. Add stays the
   * one-step path; this button is the only way into the editor on this tab.
   */
  const editDesktop = async () => {
    const region = deskRegionRef.current;
    const display = deskDisplayRef.current;
    const space = deskSpaceRef.current;
    // A window already captured on another Space is the image to edit: no
    // re-capture (the window may no longer be reachable without switching).
    const picked = space !== null && deskShot?.status === "captured" && deskShot.space === space && deskShot.display === display ? deskShot : null;
    let data: CaptureData;
    if (picked) {
      data = { path: picked.path, url: picked.url ?? "", marker: `[image: ${picked.path}]`, mode: "desktop" };
      setDeskEditWindow({ display: picked.display, space: picked.space, app: picked.app });
    } else {
      setDeskEditWindow(null);
      setDeskEditingCapture(true);
      const r = await send<{ marker: string; path: string; url: string; pixels?: { width: number; height: number } }>("desk-capture", "/my/api/see/desktop/capture", desktopCaptureBody(region, display));
      if (wasAborted(r)) return;
      setDeskEditingCapture(false);
      if (!mounted.current) return;
      if (!r.success) {
        onAppend(desktopMessage(region, display, space), "selector", DESKTOP_ATTACH_FAILED);
        return;
      }
      data = r.data as CaptureData;
    }
    // E7: too large to edit - append the plain capture with the notice instead.
    // Unreachable for desktop today by design: editLimit refuses only 'element'
    // captures; a desktop one (no DOM to re-measure) is scaled to fit instead.
    // Kept as an honest guard in case that rule ever changes.
    const limit = editLimit(data.pixels ?? { width: 0, height: 0 }, data.mode);
    if (limit.kind === "refuse") {
      onAppend(picked ? desktopWindowMessage(picked.display, picked.space, picked.app, data.path) : desktopMessage(region, display, null, data.path), "image", DESKTOP_TOO_LARGE);
      return;
    }
    setDeskEditMarks({ marks: [] });
    setDeskEdit({ data });
    setEditing({ data, kind: "page" });
  };

  const ready = scan.status === "ready" ? scan.data : null;
  const nodes = ready?.nodes ?? [];
  const capture = ready?.capture ?? null;
  const nodeByI = useMemo(() => new Map(nodes.map((n) => [n[0], n])), [nodes]);
  const listModel = useMemo(() => (ready ? buildList(ready.nodes, ready.capture, showAll, undefined, deferredQuery) : null), [ready, showAll, deferredQuery]);
  // M before the filter, for "N of M elements match.".
  const unfilteredTotal = useMemo(() => (ready && filterActive ? buildList(ready.nodes, ready.capture, showAll).total : 0), [ready, showAll, filterActive]);
  const fmt = (n: number) => n.toLocaleString("en-US");
  // §3j.2: 200ms debounce (the selector field's 400ms is for a request; this is in-memory).
  useEffect(() => {
    if (filterText === filterQuery) return;
    const t = setTimeout(() => setFilterQuery(filterText), 200);
    return () => clearTimeout(t);
  }, [filterText, filterQuery]);

  // ---- live regions (flow §5) ------------------------------------------------
  const announce = (text: string) => {
    setLive("");
    setTimeout(() => setLive(text), 30);
  };
  const shout = (text: string) => {
    setAlert("");
    setTimeout(() => setAlert(text), 30);
  };
  // The draft, the drag and the keyboard edit: shared with /my/see-desktop.
  const deskDrag = useRegionDrag({
    geometry: desk.geometry,
    canSelect: deskCanSelect,
    onApply: (region) => applyDeskRegion(region),
    onAnnounce: announce,
  });
  // The Desktop status reaches the polite region on a state change only (not
  // every seq, which would chatter at ~2 fps); a failure goes to the alert.
  useEffect(() => {
    if (tab !== "desktop") return;
    const view = desktopErrorView(desk);
    if (view) shout(view.detail ? `${view.title} ${view.detail}` : view.title);
    else announce(desktopStatusText(desk));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, desk.status]);

  // ---- V1: fresh page capture + dump on every open (P4) ----------------------
  const rescan = async (mode: "page" | "full" = scanModeRef.current) => {
    scanModeRef.current = mode;
    resetFlight();
    const seq = ++scanSeq.current;
    setScan({ status: "scanning" });
    setPageChanged(false);
    setHover(null);
    setPickMiss(null);
    setPickError(null);
    setResult(null);
    setCaptureError(null);
    // A locked pick survives a Rescan as text only: the dump indexes are new.
    setPicked(null);
    setSelectors(new Map());
    rankPending.current = new Set();
    listAnnounced.current = "";
    // §4 T6: a tab alert is about the last capture attempt, not this one.
    setTabError(null);
    // Rescan is the T4 banner's fix: the capture is refreshed from the chosen tab.
    setTabStale(false);
    announce("Capturing the page…");
    scanAbort.current?.abort();
    // The rows being ranked belong to the old dump.
    abortFlights(["rank"]);
    const controller = new AbortController();
    scanAbort.current = controller;
    // The chosen tab; else the captured one when a check found it behind another
    // tab ("Rescan to bring it back"); else whatever is in front.
    const pin = tabPin ?? (tabAway.current ? capturePin : null);
    const r = await post<PickCapture>("/my/api/see/pick-capture", pin ? { mode, tab: pin } : { mode }, controller.signal, flightName("scan"));
    // scanSeq stays the guard: a newer scan (or the unmount) bumped it.
    if (seq !== scanSeq.current || controller.signal.aborted) return;
    scanAbort.current = null;
    if (!r.success) {
      // §4 T5/T6/T9: a bad pin is its own alert (never a silent capture of the
      // wrong page); everything else keeps the existing scan-error states.
      if (r.code === "tab-gone" || r.code === "no-page" || r.code === "switch-failed") {
        const v = tabErrorView(r.code, r.error);
        setTabError(v);
        // T5: a gone/changed pin is dropped and the list refreshed; the
        // switch-failed pin stays put so the user can retry it.
        if (r.code !== "switch-failed") {
          setTabPin(null);
          tabAway.current = false;
        }
        setTabOpen(true);
        void loadTabs();
        shout(v.title);
        return;
      }
      const v = errorView(r.code, r.error, undefined, mode);
      setScan({ status: "error", view: v });
      if (v.state === "S8a") setBrowserDown(true);
      // S10: a timeout can come with a daemon restart that renumbers the tabs:
      // re-read the list (read-only), so the chip and a pin check see the new one.
      if (v.state === "S8f") void loadTabs();
      shout(v.title);
      // S8a: the type-and-append fallback starts in the Selector field (P2).
      setTimeout(() => fieldRef.current?.focus(), 0);
      return;
    }
    setBrowserDown(false);
    setScan({ status: "ready", data: r.data });
    // Every capture starts at fit-to-width, scrolled to the top.
    zoomRef.current = ZOOM_FIT;
    setZoom(ZOOM_FIT);
    pendingScroll.current = { x: 0, y: 0 };
    const isOld = isStale(r.data.capture, r.data.scrollAfter);
    setPageChanged(isOld);
    // The tab the server named, else the pin asked for. With neither, captureTab
    // below matches the pageUrl to the list.
    setCapturePin(r.data.tab !== undefined && r.data.tabTitle !== undefined ? { index: r.data.tab, titleFragment: r.data.tabTitle } : pin);
    setCaptureTabIndex(r.data.tab ?? null);
    tabAway.current = false;
    setTabStale(false);
    announce(isOld ? PAGE_CHANGED_ANNOUNCE : pageCutOff(r.data.capture) ? `Captured. ${CUT_OFF_TEXT}` : ["Captured.", r.data.capture.warning].filter(Boolean).join(" "));
  };

  // ---- §3h browser tab selector ---------------------------------------------
  // One request lists the tabs (tab --json, parsed server-side) plus the focused
  // tab's URL. Opening the list is read-only: no select-page happens here.
  const loadTabs = async () => {
    setTabsLoaded(false);
    tabsAbort.current?.abort();
    const controller = new AbortController();
    tabsAbort.current = controller;
    const r = await post<{ tabs: TabRow[]; focused: number | null; focusedUrl: string | null }>("/my/api/see/tabs", {}, controller.signal, flightName("tabs"));
    // A newer list request, or the unmount, superseded this one: drop it.
    if (controller.signal.aborted) return;
    tabsAbort.current = null;
    if (!r.success) {
      setTabRows([]);
      setTabsLoaded(true);
      setTabError(tabErrorView(r.code, r.error));
      return;
    }
    setTabRows(r.data.tabs);
    setFocusedUrl(r.data.focusedUrl);
    setTabsLoaded(true);
    announce(tabsAnnouncement(r.data.tabs.length));
  };
  const openTabList = () => {
    setTabOpen(true);
    void loadTabs();
  };
  // A pick pins {index, titleFragment} (D2: the index is positional). It never
  // rescans: with a capture loaded it only labels the capture stale (T4).
  const selectTab = (row: TabRow) => {
    setTabPin({ index: row.index, titleFragment: row.titleFragment });
    setTabOpen(false);
    setTabError(null);
    if (capture) setTabStale(true);
    announce(tabSelectedAnnouncement(row));
    tabTriggerRef.current?.focus();
  };

  // ---- modal mechanics: focus in, trap, Esc, scroll lock ---------------------
  useEffect(() => {
    // Re-arm what the cleanup below disarms: React may run this effect again
    // after its cleanup on the same instance (StrictMode's dev remount, or a
    // reused instance), and a picker still marked unmounted would drop every
    // async result (live count, upload, Desktop sources) and every preview frame.
    mounted.current = true;
    void rescan();
    // §3h: the list is read once on open so the chip and the capture's tab
    // identity are known before the user ever opens the popover. Read-only.
    void loadTabs();
    const body = document.body;
    const prevOverflow = body.style.overflow;
    body.style.overflow = "hidden";
    // T28: if the editor mounted immediately (Edit on + capture), let its own
    // mount focus take precedence over the picker's initial region focus.
    const focusTimer = window.setTimeout(() => {
      if (!editingRef.current) regionRef.current?.focus();
    }, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.isComposing) return;
        // The editor, while it is open, owns Esc: it deselects a mark, or asks
        // before discarding the marks. Closing here would drop them silently.
        if (editingRef.current) return;
        // T15: Esc closes the TOPMOST layer only. A nested layer that took
        // this Esc (the tab list, the filter field, a region edit) handled it.
        if (event.defaultPrevented) return;
        // The tab list is open but focus is elsewhere in the dialog: close
        // the list, not the dialog. T23: focus stays where it is (the
        // Selector field, the List filter...), so the next Escape there
        // reaches that layer (clear the text) before the dialog. Only focus
        // that would be lost with the list (inside it, or nowhere) goes to
        // the chip. Esc inside the list itself is TabListbox's (T15).
        if (tabOpenRef.current) {
          event.preventDefault();
          const active = document.activeElement as HTMLElement | null;
          const lost = !active || active === document.body || !!active.closest?.("[data-picker-tab-list]");
          setTabOpen(false);
          if (lost) tabTriggerRef.current?.focus();
          return;
        }
        // P3: otherwise Esc always closes, even with a locked pick.
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      // T31: the tab list's own Tab already moved focus to the control after it.
      if (event.defaultPrevented) return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      // T31b: first/last are the rendered ends. A hidden control at either
      // end (display:none on this view) would never be the active element, so
      // the wrap would never fire and native Tab would leave the dialog.
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(rendered);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        focusInOrder([...focusable].reverse());
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        focusInOrder(focusable);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      scanSeq.current++;
      pickSeq.current++;
      scanAbort.current?.abort();
      tabsAbort.current?.abort();
      abortFlights();
      mounted.current = false;
      resetFlight();
      window.clearTimeout(focusTimer);
      if (touch.current) clearTimeout(touch.current.timer);
      if (previewFrame.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(previewFrame.current);
      // Free the slot: a remount queues afresh, and a frame that still fires sees mounted false.
      previewFrame.current = null;
      document.removeEventListener("keydown", onKeyDown);
      body.style.overflow = prevOverflow;
    };
  }, []);

  // Element list live region, once per load (capture × Show all): "N elements listed." or the cap notice.
  useEffect(() => {
    if (tab !== "list" || !listModel || !capture) return;
    const key = `${capture.capturedAt}|${capture.mode}|${showAll}`;
    if (listAnnounced.current === key) return;
    listAnnounced.current = key;
    announce(listModel.options.length ? listAnnouncement(listModel, showAll) : listEmptyText(pageCutOff(capture) ? "page" : "full"));
  }, [tab, listModel]);
  // §3j.4: one announcement per settled query (deferred, so not per keystroke).
  const filterAnnounced = useRef("");
  useEffect(() => {
    if (tab !== "list" || !listModel || !filterActive) return;
    const key = deferredQuery.trim();
    if (filterAnnounced.current === key) return;
    filterAnnounced.current = key;
    const n = listModel.total;
    announce(n === 0 ? "No elements match." : n === 1 ? "1 element matches." : `${n.toLocaleString("en-US")} elements match.`);
  }, [tab, listModel, filterActive, deferredQuery]);
  // Switching to the tab moves focus to the listbox (§3c).
  useEffect(() => {
    if (tab !== "list" || !focusListNext.current) return;
    focusListNext.current = false;
    listRef.current?.focus();
  });

  // ---- coordinates -----------------------------------------------------------
  const natural = () => {
    const img = imgRef.current;
    const fallback = capture ? captureImageSize(capture) : { w: 0, h: 0 };
    return { w: img?.naturalWidth || fallback.w, h: img?.naturalHeight || fallback.h };
  };
  /** The preview's current view; scroll prefers a zoom step not yet applied to the DOM. */
  const previewView = (): PreviewView | null => {
    const region = regionRef.current;
    const n = natural();
    if (!region || !n.w || !region.clientWidth) return null;
    const pending = pendingScroll.current;
    return { fit: region.clientWidth / n.w, zoom: zoomRef.current, scrollX: pending?.x ?? region.scrollLeft, scrollY: pending?.y ?? region.scrollTop };
  };
  const measure = () => {
    const v = previewView();
    if (!v) return;
    const n = natural();
    const s = viewScale(v);
    const w = n.w * s;
    const h = n.h * s;
    setView((p) => (p.w === w && p.h === h && p.nw === n.w && p.nh === n.h ? p : { w, h, nw: n.w, nh: n.h }));
  };
  useEffect(() => {
    if (!ready) return;
    measure();
    window.addEventListener("resize", measure);
    // A scrollbar appearing changes the container width, so watch the box too.
    const ro = typeof ResizeObserver === "function" && regionRef.current ? new ResizeObserver(() => measure()) : null;
    if (ro && regionRef.current) ro.observe(regionRef.current);
    return () => {
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [ready]);

  /** Client point -> container point (CSS px from the scroll container's content origin). */
  const viewPoint = (clientX: number, clientY: number) => {
    const region = regionRef.current;
    if (!region) return null;
    const r = region.getBoundingClientRect();
    return { vx: clientX - r.left - region.clientLeft, vy: clientY - r.top - region.clientTop };
  };
  /** Client point -> document CSS px (zoom and scroll removed first), or null off the screenshot. */
  const toDoc = (clientX: number, clientY: number) => {
    if (!capture) return null;
    const v = previewView();
    const p = viewPoint(clientX, clientY);
    if (!v || !p) return null;
    measure();
    return viewToDoc(p.vx, p.vy, v, capture, natural());
  };

  // ---- zoom / pan (client-side transforms only; pick stays doc CSS px) ------------
  const zoomTo = (next: number, anchor?: { vx: number; vy: number } | null) => {
    const region = regionRef.current;
    const v = previewView();
    if (!region || !v) return;
    const a = anchor && Number.isFinite(anchor.vx) && Number.isFinite(anchor.vy) ? anchor : { vx: region.clientWidth / 2, vy: region.clientHeight / 2 };
    const nv = zoomAt(v, next, a.vx, a.vy);
    if (nv.zoom === v.zoom) return;
    pendingScroll.current = { x: nv.scrollX, y: nv.scrollY };
    zoomRef.current = nv.zoom;
    setZoom(nv.zoom);
  };
  // Apply the anchored scroll after the zoomed image has its new size.
  useLayoutEffect(() => {
    const region = regionRef.current;
    const pending = pendingScroll.current;
    if (!region || !pending) return;
    region.scrollLeft = pending.x;
    region.scrollTop = pending.y;
    pendingScroll.current = null;
    measure();
  }, [zoom, ready]);
  const overflows = () => {
    const region = regionRef.current;
    return !!region && (region.scrollWidth > region.clientWidth + 1 || region.scrollHeight > region.clientHeight + 1);
  };
  const scrollRegionTo = (x: number, y: number) => {
    const region = regionRef.current;
    if (!region) return;
    region.scrollLeft = Math.max(0, x);
    region.scrollTop = Math.max(0, y);
  };

  const canPoint = !!ready;

  // ---- V2 hover / refine -----------------------------------------------------
  const aimAt = (d: { x: number; y: number } | null): Hover | null => {
    if (!d || !canPoint) return hoverRef.current;
    const path = chainAt(nodes, d.x, d.y);
    const next = path.length ? { path, cur: path[path.length - 1]!.i, point: d } : null;
    hoverRef.current = next;
    setHover(next);
    return next;
  };

  // ---- V3 pick -----------------------------------------------------------------
  const doPick = async (i: number | null, point: { x: number; y: number } | null, path: Rect[]) => {
    const seq = ++pickSeq.current;
    setPickBusy(true);
    setPickMiss(null);
    setPickError(null);
    setResult(null);
    setCaptureError(null);
    const body = i === null ? point : point ? { i, ...point } : { i };
    const r = await send<PickResult>("pick", "/my/api/see/pick", onCapturedTab(body));
    if (seq !== pickSeq.current || wasAborted(r)) return;
    setPickBusy(false);
    if (!r.success) {
      if (r.code === "miss") {
        // V5: no dumped element here (iframe / canvas / shadow DOM).
        setPicked(null);
        setPickMiss(PICK_MISS_TEXT);
        shout(PICK_MISS_TEXT);
        return;
      }
      const v = tabRefusal(r) ?? errorView(r.code, r.error);
      if (v.state === "S8a") setBrowserDown(true);
      setPickError(v);
      shout(viewText(v));
      return;
    }
    tabAway.current = false;
    const res = r.data;
    const nextPath = path.some((n) => n.i === res.i) ? path : ancestry(nodes, res.i);
    setPicked({ result: res, path: nextPath, point });
    setHover(null);
    // What gets appended (§3f capability branch): a shadow pick's cross-root path,
    // else the ranked CSS. res.selector keeps the per-root CSS for measurement.
    setField(res.appendSelector ?? res.selector);
    setFieldError(null);
    announce(pickedAnnouncement(res.appendSelector ?? res.selector, res.matchCount, pickUnverified(res, point, capture)) + (res.adjusted ? " Adjusted to the element actually on top." : ""));
    // R1: the element moved since the dump -> the V4 note; the pick stands and picking goes on.
    const dumped = nodes.find((n) => n[0] === res.i);
    if (dumped && rectMoved(rectOf(dumped), res.rect)) {
      setPageChanged(true);
      announce(PAGE_CHANGED_ANNOUNCE);
    }
  };

  const pickHover = (h: Hover | null, point: { x: number; y: number } | null) => {
    if (!canPoint) return;
    if (h) void doPick(h.cur, point ?? h.point, h.path);
    else if (point) void doPick(null, point, []);
  };

  const stepPick = (dir: "parent" | "child") => {
    if (picked) {
      if (pickBusy) return;
      const next = step(picked.path, picked.result.i, dir);
      // Parent/Child steps send only i: never verified, never V3a.
      if (next && next.i !== picked.result.i) void doPick(next.i, null, picked.path);
      return;
    }
    const h = hoverRef.current;
    if (!h || !canPoint) return;
    const next = step(h.path, h.cur, dir);
    if (next && next.i !== h.cur) {
      const moved = { ...h, cur: next.i };
      hoverRef.current = moved;
      setHover(moved);
      announce(`${dir === "parent" ? "Parent" : "Child"}: ${tagLabel(next.tag, next)}`);
    }
  };

  // ---- Element list picks (§3c): verify-only, never adjusted, never scrolls the page ----
  const pickFromList = async (item: ListOption) => {
    if (!capture) return;
    const req = listPickRequest(item.node, capture);
    const seq = ++pickSeq.current;
    setPickBusy(true);
    setPickMiss(null);
    setPickError(null);
    setResult(null);
    setCaptureError(null);
    const r = await send<PickResult>("pick", "/my/api/see/pick", onCapturedTab(req));
    if (seq !== pickSeq.current || wasAborted(r)) return;
    setPickBusy(false);
    if (!r.success) {
      if (r.code === "miss") {
        // The row's index is gone: the DOM changed since the capture. The V4 note
        // says so; every other row stays pickable.
        setPageChanged(true);
        announce(PAGE_CHANGED_ANNOUNCE);
        return;
      }
      const v = tabRefusal(r) ?? errorView(r.code, r.error);
      if (v.state === "S8a") setBrowserDown(true);
      setPickError(v);
      shout(viewText(v));
      return;
    }
    tabAway.current = false;
    const res = r.data;
    setPicked({ result: res, path: ancestry(nodes, res.i), point: null, listCaption: listPickCaption(res.verified, req.x !== undefined) });
    setHover(null);
    hoverRef.current = null;
    // The field holds what gets appended (§3f capability branch); the per-root CSS
    // stays on the result for measurement and the context-image box.
    setField(res.appendSelector ?? res.selector);
    setFieldError(null);
    setSelectors((m) => new Map(m).set(res.i, res.shadowSelector ?? res.selector));
    // Spec §3b: what is announced must equal what is selected, so a shadow row
    // announces the same cross-root path the field/appended line carries.
    announce(pickedAnnouncement(res.appendSelector ?? res.selector, res.matchCount, !res.verified));
    if (rectMoved(rectOf(item.node), res.rect)) {
      setPageChanged(true);
      announce(PAGE_CHANGED_ANNOUNCE);
    }
  };

  /** Q-b: selectors for the visible rows in one batch request (no verify); rows keep tag · W×H until then. */
  const requestSelectors = async (is: number[]) => {
    const want = is.filter((i) => !rankPending.current.has(i)).slice(0, 200);
    if (!want.length) return;
    want.forEach((i) => rankPending.current.add(i));
    const seq = scanSeq.current;
    const r = await send<{ rows: RankRow[] }>("rank", "/my/api/see/rank", onCapturedTab({ is: want }));
    if (seq !== scanSeq.current || wasAborted(r)) return;
    if (!r.success) {
      // Free the rows so the next scroll asks again instead of leaving them unranked until Rescan.
      want.forEach((i) => rankPending.current.delete(i));
      tabRefusal(r);
      return;
    }
    setSelectors((m) => {
      const next = new Map(m);
      // A row inside a shadow root shows its cross-root path (the per-root CSS
      // alone would not describe it); the marker comes from the selector kind.
      for (const row of r.data.rows) if (!("miss" in row)) next.set(row.i, row.shadowSelector ?? row.selector);
      return next;
    });
  };

  const switchTab = (next: "page" | "list" | "desktop", focusList = false) => {
    // While the editor is open the tabs are gone: the arrow keys and any other
    // caller must not switch either.
    if (editing) return;
    setTab(next);
    if (next === "list" && focusList) focusListNext.current = true;
    if (next === "page") revealPick.current = !!picked;
  };

  /**
   * §3e Clear: reset everything made since the capture (pick + chain, field,
   * cautions, pick/capture errors, capture result, list selection, preview);
   * keep the capture, V4, zoom/scroll, tab, Show all and Recent.
   */
  const clearAll = () => {
    pickSeq.current++;
    resetFlight();
    setPickBusy(false);
    setPicked(null);
    hoverRef.current = null;
    setHover(null);
    setGhost(null);
    setField("");
    setFieldError(null);
    setCount(null);
    setPickMiss(null);
    setPickError(null);
    setResult(null);
    setCaptureError(null);
    // E5: closing the editor discards its marks without a confirm; its own
    // unmount cleanup aborts the Done upload and cancels the id.
    closeEditor();
    setEditSource(null);
    previewNext.current = null;
    setPreviewI(null);
    setClearSeq((n) => n + 1);
    announce("Cleared. Pick an element or type a selector.");
  };
  // E5c: the programmatic path stays available while the editor owns the screen.
  useEffect(() => {
    onReady?.({ clearAll });
  });
  // After the reset has rendered (and the list has reset itself), focus the current tab's pick surface.
  useEffect(() => {
    if (clearSeq) (tab === "list" ? listRef.current : regionRef.current)?.focus();
  }, [clearSeq]);

  // Wheel matrix (non-passive so it can stop the browser's own zoom/scroll):
  // Alt+wheel = ancestry refine, checked first; Ctrl/⌘+wheel (trackpad pinch
  // arrives as ctrl+wheel) = zoom around the cursor; plain/Shift+wheel = the
  // browser scrolls this container, and overscroll-behavior stops chaining.
  useEffect(() => {
    const region = regionRef.current;
    if (!region) return;
    const onWheel = (e: WheelEvent) => {
      if (e.altKey) {
        e.preventDefault();
        stepPick(e.deltaY < 0 ? "parent" : "child");
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (ready) zoomTo(zoomRef.current * wheelZoomFactor(e.deltaY), viewPoint(e.clientX, e.clientY));
      }
    };
    region.addEventListener("wheel", onWheel, { passive: false });
    return () => region.removeEventListener("wheel", onWheel);
  });

  // ---- pointer: mouse + touch press-and-hold (A1/A2) ---------------------------
  const cancelTouch = () => {
    if (touch.current) clearTimeout(touch.current.timer);
    touch.current = null;
    setAim(null);
  };
  const isTouch = (e: React.PointerEvent) => e.pointerType === "touch" || e.pointerType === "pen";
  const twoFinger = () => {
    const [a, b] = Array.from(touches.current.values());
    if (!a || !b) return null;
    const mid = viewPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
    return mid ? { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: mid.vx, y: mid.vy } } : null;
  };
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    pointerType.current = e.pointerType || "mouse";
    if (!ready) return;
    const region = e.currentTarget;
    if (!isTouch(e)) {
      // Drag-to-pan whenever the image overflows its viewport (even at 1x).
      if (e.button === 0 && overflows()) {
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: region.scrollLeft, st: region.scrollTop, panning: false };
        try {
          region.setPointerCapture(e.pointerId);
        } catch {
          // synthetic pointers have no capture
        }
      }
      return;
    }
    try {
      region.setPointerCapture(e.pointerId);
    } catch {
      // synthetic pointers have no capture
    }
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.current.size === 2) {
      // Second finger: pinch-zoom this image (never a pick).
      cancelTouch();
      const f = twoFinger();
      if (f && f.dist > 0) pinch.current = { dist: f.dist, zoom: zoomRef.current, mid: f.mid, scroll: { x: region.scrollLeft, y: region.scrollTop } };
      return;
    }
    if (touches.current.size > 2) return;
    cancelTouch();
    const t = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, holding: false, moved: false, panning: false, sl: region.scrollLeft, st: region.scrollTop, timer: 0 as unknown as ReturnType<typeof setTimeout> };
    if (canPoint) {
      t.timer = setTimeout(() => {
        if (touch.current !== t || t.panning) return;
        t.holding = true;
        setPicked(null);
        setAim({ x: t.x, y: t.y });
        aimAt(toDoc(t.x, t.y - AIM_OFFSET));
      }, HOLD_MS);
    }
    touch.current = t;
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isTouch(e)) {
      if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const p = pinch.current;
      if (p) {
        const f = twoFinger();
        if (!f) return;
        const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, (p.zoom * f.dist) / p.dist));
        const k = z / p.zoom;
        // Keep the pinched image point under the fingers' midpoint as it moves.
        const next = { x: (p.mid.x + p.scroll.x) * k - f.mid.x, y: (p.mid.y + p.scroll.y) * k - f.mid.y };
        if (z !== zoomRef.current) {
          pendingScroll.current = { x: Math.max(0, next.x), y: Math.max(0, next.y) };
          zoomRef.current = z;
          setZoom(z);
        } else scrollRegionTo(next.x, next.y);
        return;
      }
      const t = touch.current;
      if (!t || e.pointerId !== t.id) return;
      t.x = e.clientX;
      t.y = e.clientY;
      if (Math.hypot(t.x - t.sx, t.y - t.sy) > TAP_SLOP) t.moved = true; // screen px at any zoom
      if (t.holding) {
        setAim({ x: t.x, y: t.y });
        aimAt(toDoc(t.x, t.y - AIM_OFFSET));
      } else if (t.moved) {
        // Moving before the hold: one-finger pan of the image, not a pick.
        clearTimeout(t.timer);
        t.panning = true;
        scrollRegionTo(t.sl - (t.x - t.sx), t.st - (t.y - t.sy));
      }
      return;
    }
    const d = drag.current;
    if (d && e.pointerId === d.id) {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.panning && Math.hypot(dx, dy) > TAP_SLOP) {
        d.panning = true;
        setPanning(true);
      }
      if (d.panning) {
        scrollRegionTo(d.sl - dx, d.st - dy);
        return;
      }
    }
    if (picked) {
      // Locked: the box stays; a light dashed outline shows what the next click would pick (§3e).
      const d = canPoint ? toDoc(e.clientX, e.clientY) : null;
      const path = d ? chainAt(nodes, d.x, d.y) : [];
      setGhost(path[path.length - 1] ?? null);
      return;
    }
    aimAt(toDoc(e.clientX, e.clientY));
  };
  const endDrag = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.panning) {
      suppressClick.current = true; // the click that ends a pan is not a pick
      setPanning(false);
    }
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTouch(e)) {
      if (drag.current && e.pointerId === drag.current.id) endDrag();
      return;
    }
    touches.current.delete(e.pointerId);
    if (pinch.current) {
      if (touches.current.size < 2) pinch.current = null;
      return; // fingers lifting from a pinch never pick
    }
    const t = touch.current;
    if (!t || e.pointerId !== t.id) return;
    const { holding, moved } = t;
    cancelTouch();
    if (!canPoint) return;
    if (holding) {
      const d = toDoc(t.x, t.y - AIM_OFFSET);
      pickHover(hoverRef.current, d); // lift to pick at the aimed point
    } else if (!moved) {
      const d = toDoc(e.clientX, e.clientY); // quick tap picks directly
      if (d) pickHover(aimAt(d), d);
    }
  };
  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    touches.current.delete(e.pointerId);
    if (touches.current.size < 2) pinch.current = null;
    if (drag.current && e.pointerId === drag.current.id) endDrag();
    cancelTouch();
  };
  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (pointerType.current === "touch" || pointerType.current === "pen" || e.button !== 0) return;
    if (!canPoint) return;
    const d = toDoc(e.clientX, e.clientY);
    if (!d) return;
    // Keep a ↑/↓ refine made at this exact point; otherwise re-aim at the click.
    const h = hoverRef.current;
    const same = h && Math.abs(h.point.x - d.x) < 1 && Math.abs(h.point.y - d.y) < 1;
    pickHover(same ? h : aimAt(d), d);
  };
  /**
   * Keyboard start without a pointer (spec v3.3 §8): seed the hover point at
   * the screenshot's centre, so ↑/↓/Enter work from the keyboard alone.
   */
  const seedCentre = (): boolean => {
    if (!capture || !canPoint || picked || hoverRef.current) return false;
    measure();
    const n = natural();
    if (!n.w || !n.h) return false;
    // The centre of what is visible (zoomed/scrolled), else the image centre.
    const region = regionRef.current;
    const v = previewView();
    const seen = v && region && region.clientHeight ? viewToDoc(region.clientWidth / 2, region.clientHeight / 2, v, capture, n) : null;
    if (!aimAt(seen ?? imageToDoc(n.w / 2, n.h / 2, capture))) return false;
    announce(CENTRE_SEED_TEXT);
    return true;
  };
  const onRegionFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    let keyboard = false;
    try {
      keyboard = e.currentTarget.matches(":focus-visible");
    } catch {
      // older engines: the first arrow/Enter seeds instead
    }
    if (keyboard) seedCentre();
  };
  const onRegionKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const region = regionRef.current;
    // Zoom and scroll keys (keyboard parity with wheel/drag); ↑/↓ stay ancestry.
    if (ready && region && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const page = region.clientHeight * 0.9;
      const pan = 40;
      const keys: Record<string, () => void> = {
        "+": () => zoomTo(zoomStep(zoomRef.current, 1)),
        "=": () => zoomTo(zoomStep(zoomRef.current, 1)),
        "-": () => zoomTo(zoomStep(zoomRef.current, -1)),
        _: () => zoomTo(zoomStep(zoomRef.current, -1)),
        "0": () => zoomTo(ZOOM_FIT),
        PageDown: () => scrollRegionTo(region.scrollLeft, region.scrollTop + page),
        PageUp: () => scrollRegionTo(region.scrollLeft, region.scrollTop - page),
        Home: () => scrollRegionTo(0, 0),
        End: () => scrollRegionTo(region.scrollLeft, region.scrollHeight),
      };
      if (e.shiftKey) {
        Object.assign(keys, {
          ArrowLeft: () => scrollRegionTo(region.scrollLeft - pan, region.scrollTop),
          ArrowRight: () => scrollRegionTo(region.scrollLeft + pan, region.scrollTop),
          ArrowUp: () => scrollRegionTo(region.scrollLeft, region.scrollTop - pan),
          ArrowDown: () => scrollRegionTo(region.scrollLeft, region.scrollTop + pan),
        });
      }
      const act = keys[e.key];
      if (act) {
        e.preventDefault();
        act();
        return;
      }
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter") && !picked && !hoverRef.current) {
      e.preventDefault();
      seedCentre(); // the first key only places the point; the next one acts
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      stepPick("parent");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      stepPick("child");
    } else if (e.key === "Enter" && hoverRef.current && !picked) {
      e.preventDefault();
      pickHover(hoverRef.current, null);
    }
  };

  // ---- selector field state ------------------------------------------------------
  const sel = field.trim();
  const kind = classify(sel);
  const fromPick = !!picked && sel === picked.result.selector;
  const knownCount = fromPick ? picked!.result.matchCount : count && count.selector === sel ? count.n : null;
  const problem = sel ? selectorProblem(sel) : null;
  const typedUnchecked = browserDown && kind === "css" && !fromPick;
  const noMatch = kind === "css" && knownCount === 0 && !typedUnchecked; // S6
  const multi = kind === "css" && knownCount !== null && knownCount > 1; // S5
  // §3a.2 D4: the note shows the count for every measurable kind (CSS and an
  // available >>>), never for @ref; the S5/S6 blocks above stay CSS-only.
  const noteCount = kind !== "ref";
  const verdict = result ? verdictOf(result.data) : null;

  // The capture's tab (derived below, never the current pin: that one may have
  // changed since) rides in the command as `--tab N`, so running it targets the
  // same tab the image came from. Unknown tab => no flag, never a guess.
  const captureTabForCommand = capture
    ? captureTabIndex ?? (capturePin ? capturePin.index : capturedTabIndex(tabRows, capture.pageUrl, focusedUrl))
    : null;
  // A capture without a known URL still carries its tab, so the context exists
  // whenever a capture does; the Page line itself stays URL-gated in the model.
  const pageCtx = capture
    ? {
        pageUrl: capture.pageUrl,
        pageRequest: fromPick ? picked!.result.pageRequest ?? null : null,
        tab: captureTabForCommand,
        source: capture.source ?? null,
      }
    : null;
  // A block builder, not a finished string: the screenshot line goes in only
  // once the context image has actually uploaded.
  type PickBlock = (shot: PickShot | null) => string;
  const blockFor = (note: AppendNote): PickBlock => (shot) => pickMessage(sel, note, pageCtx, shot);
  const lineFor = (addAnyway = false) =>
    blockFor(appendNote({ selector: sel, matchCount: knownCount, unreachable: typedUnchecked, addAnyway }));

  /**
   * Where the selector's element is in the picture: null when that cannot be
   * known, undefined when a typed selector has not been looked up yet.
   */
  type Place = ShadowRect | null | undefined;
  const typedPlace = (list: ShadowRect[], first?: ScanRow): Place => placeInScan(list[0], nodes, first && first.scan === capture?.scanId ? first : undefined);
  // The picture is the scan's: an element that moved since is where the scan has it.
  const pickedRow = fromPick ? nodeByI.get(picked!.result.i) : undefined;
  const place: Place = fromPick && !ready?.pictureDiffers
    ? pickedRow ? rectOf(pickedRow) : picked!.result.rect
    : kind === "ref" || browserDown || ready?.pictureDiffers
      ? null
      : rects?.selector === sel
        ? typedPlace(rects.list, rects.first)
        : undefined;
  const planFor = (at: Place, image: { w: number; h: number }) => (capture && at ? contextPlan(capture, image, { rect: at, selector: sel }) : null);
  /** Why the selector will go out without a screenshot, once that is known. */
  const willSkip =
    !capture || !sel || problem || noMatch || result || !attachContext || place === undefined
      ? null
      : place === null
        ? CONTEXT_WILL_SKIP_UNPLACED
        : planFor(place, captureImageSize(capture))!.shows
          ? null
          : CONTEXT_WILL_SKIP;
  /** Add came before the typing pause's own lookup: ask now. */
  const lookUpPlace = async (): Promise<Place> => {
    cancelLiveCount();
    setLiveChecking(false);
    const r = await send<Lookup>("rect", "/my/api/see/rect", onCapturedTab({ selector: sel }));
    return r.success ? typedPlace(r.data.rects ?? [], r.data.first) : null;
  };

  /**
   * §1b: with a capture loaded and the opt-out on, the selector line goes out with
   * a context image above it, in the same single append, the element boxed and
   * labelled. A picture that would not show the element is left out. That, and
   * a draw or upload failure, appends the line alone and says so.
   */
  const appendLine = async (block: PickBlock, known: Place = place) => {
    writeRecent(sel);
    if (!capture || !attachContext) {
      onAppend(block(null), "selector");
      return;
    }
    const seq = resetSeq.current;
    appendAbort.current?.controller.abort();
    const flight = { controller: new AbortController(), id: newContextId() };
    const { signal } = flight.controller;
    appendAbort.current = flight;
    setAttaching(true);
    let shot: PickShot | null = null;
    let aborted = false;
    let notice: string = CONTEXT_ATTACH_FAILED;
    try {
      const at = known === undefined ? await lookUpPlace() : known;
      const plan = planFor(at, natural());
      if (!plan?.shows) notice = at ? CONTEXT_MISSING : CONTEXT_MISSING_UNPLACED;
      else
        shot = { path: await contextImageApi.upload(await contextImageApi.compose(capture.url, plan, signal), flight.id, signal), shows: plan.shows };
    } catch (err) {
      // An abort is a start-over the user made: silent. Anything else falls through to the failure notice.
      aborted = isAbortError(err) || signal.aborted;
    }
    // Only the current flight ends the busy state; clearing the ref here means a
    // later Clear/close can never cancel an image that is about to be (or is) in the textarea.
    const current = appendAbort.current === flight;
    if (current) {
      appendAbort.current = null;
      if (mounted.current) setAttaching(false);
    }
    // Dropped (abort, superseded, or a reset after the upload: the resetSeq second guard):
    // cancel exactly this id, so a file that still landed (tunnels drop disconnects) is removed.
    if (aborted || !current || seq !== resetSeq.current) {
      contextImageApi.cancel(flight.id);
      return;
    }
    if (shot) {
      onAppend(block(shot), "selector");
      return;
    }
    // A real failure appends the block without its Screenshot line, so this id is never referenced either.
    contextImageApi.cancel(flight.id);
    onAppend(block(null), "selector", notice);
  };
  const toggleAttach = (on: boolean) => {
    setAttachContext(on);
    writeAttach(on);
  };

  /** Add to message: the single write point (append-only, never sends). */
  const addToMessage = async () => {
    if (result) {
      if (verdict?.kind === "mismatch") return; // S7m: the capture is void
      // The URL comes from the capture that produced this image (result.data),
      // never from the earlier selector scan's capture. No URL -> marker alone.
      // §5: an edited capture carries the "Marked up by the user" line after it.
      const marker = markerLine(result.data.marker, { mode: result.data.mode, pageUrl: result.data.pageUrl, source: result.data.source });
      const edited = editSource ? editedLine(editSource.marks) : "";
      // Whoever reads the message sees the picture without the picker's warning.
      const note = result.data.warning ? `- Note: ${result.data.warning}` : "";
      onAppend([marker, edited, note].filter(Boolean).join("\n"), "image");
      return;
    }
    const issue = selectorProblem(sel);
    if (issue) {
      setFieldError(issue);
      shout(issue);
      fieldRef.current?.focus();
      return;
    }
    if (kind === "css" && !fromPick && !typedUnchecked && knownCount === null) {
      // P1: typed CSS + reachable browser -> get count first.
      setChecking(true);
      const seq = resetSeq.current;
      const r = await send<{ count: number }>("count", "/my/api/see/count", onCapturedTab({ selector: sel }));
      setChecking(false);
      if (seq !== resetSeq.current || wasAborted(r)) return;
      const refused = tabRefusal(r);
      if (refused) {
        setRefusal(refused);
        shout(viewText(refused));
        return;
      }
      if (r.success) {
        setRefusal(null);
        setCount({ selector: sel, n: r.data.count });
        if (r.data.count === 0) {
          shout(`No element matches selector "${sel}".`);
          return; // S6: append blocked, Add anyway offered
        }
        if (r.data.count > 1) announce(`Matches ${r.data.count} elements, all boxed on the screenshot; capture takes the first.`);
        void appendLine(blockFor(appendNote({ selector: sel, matchCount: r.data.count })));
        return;
      }
      if (r.code === "unreachable") {
        // The browser dropped since the scan: append, honestly marked (P2+P7).
        setBrowserDown(true);
        void appendLine(blockFor(appendNote({ selector: sel, unreachable: true })), null);
        return;
      }
      setFieldError(r.error);
      shout(r.error);
      return;
    }
    if (noMatch) return;
    void appendLine(lineFor());
  };

  const addAnyway = () => {
    if (!noMatch) return;
    void appendLine(lineFor(true), null);
  };

  // ---- Capture (S7 / S7m / S7c / S6 / S8x) --------------------------------------
  // §3d: open the editor on a capture and its marks (a fresh result starts empty).
  const openEditor = (src: { data: CaptureData; marks: EditMarks }) => {
    setEditedMarks(src.marks);
    setEditing({ data: src.data, kind: result?.kind ?? "page", ...(result?.selector ? { selector: result.selector } : {}) });
  };

  const runCapture = async (k: CaptureKind) => {
    if (k === "element" && (!sel || problem)) return;
    setCapturing(k);
    setCaptureError(null);
    setResult(null);
    announce("Capturing…");
    const body = k === "element" ? { selector: sel } : k === "full" ? { full: true } : {};
    const seq = resetSeq.current;
    const r = await send<CaptureData>("capture", "/my/api/see/capture", onCapturedTab(body));
    setCapturing(null);
    if (seq !== resetSeq.current || wasAborted(r)) return;
    if (!r.success) {
      const v = tabRefusal(r) ?? errorView(r.code, r.error, k === "element" ? sel : undefined);
      if (v.state === "S8a") setBrowserDown(true);
      setCaptureError(v);
      shout(v.title);
      return;
    }
    // The capture brought its tab to the front.
    tabAway.current = false;
    setRefusal(null);
    const captured = { data: r.data, kind: k, ...(k === "element" ? { selector: sel } : {}) };
    setResult(captured);
    // A fresh capture is not edited: the badge and Edit again go away with it.
    setEditSource(null);
    const v = verdictOf(r.data);
    // §3h: with Edit on, a usable capture opens the editor instead of staying a
    // result. A void capture (mismatch) is never edited, and a refused one
    // stays a plain result with the E7 notice.
    if (editOnRef.current && v.kind !== "mismatch") {
      const limit = editLimit(r.data.pixels ?? { width: 0, height: 0 }, r.data.mode);
      if (limit.kind !== "refuse") {
        setEditedMarks({ marks: [] });
        setEditing(captured);
        return;
      }
      // E7: the notice is the last word; the capture stays a plain result.
      shout("Too large to edit; showing the capture instead.");
      return;
    }
    if (v.kind === "mismatch") shout("Mismatch, capture void.");
    else announce(v.kind === "match" ? "Measurable capture, match." : v.kind === "content" ? "Content only capture." : ["Page capture, no size check.", r.data.warning].filter(Boolean).join(" "));
  };

  const copyCommand = async () => {
    if (!sel || problem) return;
    try {
      // Copy is for running, not for pasting into the message: no `!`, no backticks.
      await navigator.clipboard.writeText(
        runLine(sel, appendNote({ selector: sel, matchCount: knownCount, unreachable: typedUnchecked }), pageCtx),
      );
      announce("Copied command.");
    } catch {
      shout("Copy failed: the browser blocked clipboard access.");
    }
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) onFieldChange(text.trim());
    } catch {
      announce("Paste with Ctrl+V or ⌘V.");
    }
    fieldRef.current?.focus();
  };
  const onFieldChange = (value: string) => {
    resetFlight();
    setField(value);
    setFieldError(null);
    setResult(null);
    setCaptureError(null);
    // §3a.1 D2 / §3a.2: a shown count and its boxes belong to the old text.
    setCount(null);
    setRects(null);
    // A field edit is a start-over (see resetSeq): the locked pick and its ghost
    // belong to the old text, so drop them and let hover/clicks aim again. An
    // in-flight pick is dropped too, so it can neither re-lock the box nor
    // overwrite the text the user is now typing (P3).
    pickSeq.current++;
    setPickBusy(false);
    setPicked(null);
    setGhost(null);
  };

  // ---- §3a.1 (OQ-24) + §3a.2 (OQ-25): advisory count and boxes while typing --
  // One idle-debounced probe per pause (D2). Every keystroke/reset cancels the
  // pending timer and bumps the sequence, so an in-flight response for old text
  // is dropped and at most one probe is ever in flight. The one request returns
  // count AND rects from the same moment (/my/api/see/rect), so the note and the
  // boxes can never disagree; Add stays authoritative (D3).
  useEffect(() => {
    cancelLiveCount();
    setLiveChecking(false);
    if (!liveCountEligible({ selector: sel, fromPick, browserDown, captureReady: !!ready })) return;
    probe(sel);
    return () => probe.cancel();
  }, [sel, fromPick, browserDown, ready, liveCountDebounceMs]);

  // ---- overlay geometry ------------------------------------------------------------
  const scale = view.nw ? view.w / view.nw : 0;
  const pickedNode = picked ? nodeByI.get(picked.result.i) : undefined;
  const shownNode: Rect | null = picked
    ? (pickedNode ? rectOf(pickedNode) : { i: picked.result.i, tag: picked.result.tag, ...picked.result.rect })
    : hover
      ? (hover.path.find((r) => r.i === hover.cur) ?? null)
      : null;
  /** Doc CSS rect -> display box over the zoomed screenshot; null while there is nothing to draw on. */
  const displayBox = (r: Rect | null) => {
    if (!r || !capture || !scale) return null;
    const b = docRectToImage(r, capture);
    return { left: b.x * scale, top: b.y * scale, width: b.w * scale, height: b.h * scale };
  };
  const box = displayBox(shownNode);
  const ghostBox = picked ? displayBox(ghost) : null;
  const tagText = picked ? picked.result.selector : hover && shownNode ? tagLabel(shownNode.tag, shownNode) : "";
  // §3a.2 D1: the advisory group — typed text's on-image matches, only while no
  // pick/hover box owns the still (one primary). Same guards as displayBox
  // (capture, scale). All boxes are equal.
  const advisory = advisoryBoxes({
    rects: rects && rects.selector === sel ? rects.list : null,
    capture,
    scale,
    image: { w: view.nw, h: view.nh },
    picked: !!picked,
    hover: !!hover,
  });

  // After a pick, scroll the image viewport (never the dialog, never the
  // user's page) the least amount that shows the locked box.
  const pickedI = picked?.result.i;
  useEffect(() => {
    const region = regionRef.current;
    if (pickedI === undefined || !region || !box) return;
    // Picked from the list while the screenshot is hidden: reveal it when the tab returns.
    if (!region.clientWidth && tab === "list") {
      revealPick.current = true;
      return;
    }
    scrollRegionTo(
      nearestScroll(box.left, box.width, region.scrollLeft, region.clientWidth),
      nearestScroll(box.top, box.height, region.scrollTop, region.clientHeight),
    );
  }, [pickedI]);

  // Back on Pick on page: re-measure, then show the locked box (nearestScroll).
  useLayoutEffect(() => {
    if (tab !== "page") return;
    measure();
  }, [tab]);
  useLayoutEffect(() => {
    const region = regionRef.current;
    if (!revealPick.current || tab !== "page" || !region || !box) return;
    revealPick.current = false;
    scrollRegionTo(
      nearestScroll(box.left, box.width, region.scrollLeft, region.clientWidth),
      nearestScroll(box.top, box.height, region.scrollTop, region.clientHeight),
    );
  });

  // F4: clamp the read-only tag inside the screenshot after it has a size.
  useLayoutEffect(() => {
    const tag = tagRef.current;
    if (!tag || !box) return;
    const pos = placeTag(box, { width: tag.offsetWidth, height: tag.offsetHeight }, { width: view.w, height: view.h });
    tag.style.left = `${pos.left}px`;
    tag.style.top = `${pos.top}px`;
  });

  // ---- the <1024px action rail (§3g, mobile toolbar §4) ---------------------------------
  // `data-overflow` names the side that still hides content, so an edge fade is
  // only drawn where there really is more to swipe to.
  const railRef = useRef<HTMLDivElement>(null);
  const railFrame = useRef<number | null>(null);
  const onDesktopTab = tab === "desktop";
  const [railFades, setRailFades] = useState<RailOverflow>("none");
  const measureRail = () => {
    const el = railRef.current;
    if (!el) return;
    const next = railOverflow(el.scrollWidth, el.clientWidth, el.scrollLeft);
    setRailFades((was) => (was === next ? was : next));
  };
  // rAF-throttled: a flick fires `scroll` far more often than it changes the answer.
  useEffect(() => {
    const el = railRef.current;
    if (desktop || !el) return;
    const onScroll = () => {
      if (railFrame.current !== null) return;
      railFrame.current = nextFrame(() => {
        railFrame.current = null;
        measureRail();
      });
    };
    measureRail();
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", measureRail);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measureRail) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", measureRail);
      ro?.disconnect();
      if (railFrame.current !== null) {
        cancelFrame(railFrame.current);
        railFrame.current = null;
      }
    };
    // The rail unmounts while the Desktop tab owns the bar: re-attach to the new node.
  }, [desktop, onDesktopTab]);
  // The rail's content changes with the state (a result arrives, the tab switches),
  // and a ResizeObserver on the scroller never sees that: its own box did not move.
  // Re-measure after every render instead - two property reads, and the state only
  // changes when the answer does.
  useLayoutEffect(() => {
    if (!desktop) measureRail();
  });
  // §4d: the rail's order is fixed - buttons never reshuffle under the user's
  // thumb. Only the scroll port reacts, and only on a state transition, never on
  // every render. This moves no focus.
  const railWas = useRef({ pageChanged: false, picked: false, result: false, clearSeq: 0 });
  useEffect(() => {
    const was = railWas.current;
    const now = { pageChanged, picked: !!picked, result: !!result, clearSeq };
    railWas.current = now;
    const el = railRef.current;
    if (desktop || !el) return;
    const reduce = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduce ? "auto" : "smooth";
    if (now.clearSeq !== was.clearSeq) {
      el.scrollTo?.({ left: 0, behavior });
      return;
    }
    // A changed page points the user at Rescan; a locked pick and an arriving result send
    // them to the Capture group, which is what they need next.
    const to = now.pageChanged && !was.pageChanged ? "view" : (now.result && !was.result) || (now.picked && !was.picked) ? "capture" : null;
    if (!to) return;
    const group = el.querySelector(`[data-rail-group="${to}"]`) as HTMLElement | null;
    group?.scrollIntoView?.({ inline: "start", block: "nearest", behavior });
  }, [desktop, pageChanged, picked, result, clearSeq]);

  // ---- render ----------------------------------------------------------------------------
  const scanError = scan.status === "error" ? scan.view : null;
  // One "Can't reach the browser." box at a time: a failed tab list during an
  // S8a scan/capture error repeats it, so the tab alert yields to that box.
  const browserBoxShown = scanError?.state === "S8a" || captureError?.state === "S8a";
  const captureBlocked = !ready || browserDown || capturing !== null;
  const addDisabled = result ? verdict?.kind === "mismatch" : !sel || !!problem || noMatch || checking || pickBusy || attaching;
  const freshness = capture ? new Date(capture.capturedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "";
  // §4 T4: the tab the loaded capture came from, derived (never stored) so it
  // follows the list whenever it arrives: the capture's pin, else its pageUrl.
  const captureTab = capture
    ? (() => {
        const i = captureTabForCommand;
        if (i === null) return null;
        if (capturePin?.index === i) return tabRows.find((t) => t.index === i) ?? { index: i, titleFragment: capturePin.titleFragment, focused: false };
        return tabRows.find((t) => t.index === i) ?? null;
      })()
    : null;
  // T26: a stale pin from a reconnect / closed tab must not name a tab that is
  // no longer in the list.
  const nextTab = tabChipRow(tabRows, tabPin);
  const nowTab = nextTab?.index ?? null;
  // The chip names the tab the shown capture came from. A tab chosen since is
  // the T4 banner's to name, until Rescan captures it.
  const chipTab = capture ? captureTab : nextTab;
  const coarse = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  // §2c: the desktop sentences run 55-88 characters; below 1024px the hint is one
  // truncated line, so every state also has a short form (PO-approved copy). The
  // full sentence stays in the a11y tree either way: the screenshot region keeps
  // aria-describedby="selector-picker-hint".
  const hints = tab === "desktop"
    ? desk.frame && deskCanSelect
      ? { long: "Drag to capture a region, or press Enter, then arrow keys to move, Shift+arrow keys to resize, Enter to apply, Escape to cancel.", short: "Drag or press Enter to pick a region." }
      : desk.frame && !desk.geometry.region
        ? { long: REGION_UNAVAILABLE, short: REGION_UNAVAILABLE }
        : { long: "Starting desktop capture…", short: "Starting desktop capture…" }
    : tab === "list" && ready
    ? picked
      ? { long: "Picked. Use ↑ Parent / ↓ Child to adjust, or pick another row.", short: "Picked. ↑/↓ to refine." }
      : { long: "Use ↑/↓ to move through the elements and Enter to pick. Type a name to jump.", short: "↑/↓ to move, Enter to pick." }
    : !ready
    ? scan.status === "scanning"
      ? { long: "Capturing the page…", short: "Capturing the page…" }
      : { long: "Picking needs a capture. Type a selector instead.", short: "Needs a capture. Type a selector." }
    : picked
      ? { long: "Picked. Use ↑ Parent / ↓ Child to adjust, or click another element.", short: "Picked. ↑/↓ to refine." }
      : coarse
        ? { long: "Hold and drag to aim. Lift to pick. Tap picks directly.", short: "Hold and drag to aim." }
        : { long: "Point at an element and click to pick it. Alt+scroll or ↑/↓ to pick the parent or child.", short: "Click an element to pick it." };
  const hint = desktop ? hints.long : hints.short;
  const canClear = !editing && (!!picked || field !== "" || !!result || !!captureError || !!pickMiss || !!pickError || !!fieldError);
  const atTop = picked ? picked.path[0]?.i === picked.result.i : true;
  const atBottom = picked ? picked.path[picked.path.length - 1]?.i === picked.result.i : true;

  // §5: ONE descriptor per toolbar control, in desktop reading order (view bar,
  // refine row, actions row). Both branches below pick from this array by id, so
  // the disabled logic, the handler and the labels are written once. A control
  // whose `visible` is false is rendered in neither branch.
  const refineOff = !picked || pickBusy;
  const toolbar: Ctl[] = [
    { id: "rescan", label: "Rescan", deskCls: " min-h-10", onClick: () => void rescan(), disabled: scan.status === "scanning" || scanError?.state === "S8a" },
    { id: "zoomOut", label: "−", aria: "Zoom out", cls: " px-0", onClick: () => zoomTo(zoomStep(zoomRef.current, -1)), disabled: !ready || zoom <= ZOOM_MIN },
    { id: "zoomIn", label: "+", aria: "Zoom in", cls: " px-0", onClick: () => zoomTo(zoomStep(zoomRef.current, 1)), disabled: !ready || zoom >= ZOOM_MAX },
    { id: "fit", label: "Fit", aria: "Fit to width", onClick: () => zoomTo(ZOOM_FIT), disabled: !ready || zoom === ZOOM_FIT },
    { id: "parent", label: "↑ Parent", onClick: () => stepPick("parent"), disabled: refineOff || atTop },
    { id: "child", label: "↓ Child", onClick: () => stepPick("child"), disabled: refineOff || atBottom },
    // §3e: Clear = start over here (stays open); Esc/✕ = leave (P3). aria-disabled keeps it in the tab order.
    {
      id: "clear",
      label: "Clear",
      aria: "Clear selection",
      soft: true,
      data: "data-picker-clear",
      cls: " aria-disabled:cursor-not-allowed aria-disabled:opacity-45",
      deskCls: " mr-auto",
      // E5c: while the editor is open it owns the screen: Clear is not reachable.
      visible: !editing,
      onClick: () => {
        if (canClear) clearAll();
      },
      disabled: !canClear,
    },
    { id: "copy", label: "Copy command", onClick: copyCommand, disabled: !sel || !!problem },
    { id: "recapture", label: "Re-capture", visible: !!result, onClick: () => void runCapture(result!.kind), disabled: captureBlocked },
    {
      id: "addCommand",
      label: "Add command instead",
      visible: !!result && verdict?.kind === "mismatch",
      onClick: () => void appendLine(lineFor()),
      disabled: !sel || !!problem || noMatch || attaching,
    },
    {
      ...editChip(editOn),
      short: "Edit",
      data: "data-picker-edit-ctl",
      onToggle: () => {
        const next = !editOn;
        setEditOn(next);
        writeEdit(next);
        announce(next ? "Edit on: captures open the editor." : "Edit off.");
      },
      disabled: capturing !== null,
    },
    {
      id: "capturePage",
      label: capturing === "page" ? "Capturing…" : "Capture page",
      short: capturing === "page" ? undefined : "Page",
      visible: !result,
      onClick: () => void runCapture("page"),
      disabled: captureBlocked,
    },
    {
      id: "captureFull",
      label: capturing === "full" ? "Capturing…" : "Capture full",
      short: capturing === "full" ? undefined : "Full",
      visible: !result,
      onClick: () => void runCapture("full"),
      disabled: captureBlocked,
    },
    {
      id: "captureElement",
      label: capturing === "element" ? "Capturing…" : kind === "ref" && sel ? "Capture (content only) ▶" : "Capture ▶",
      visible: !result,
      onClick: () => void runCapture("element"),
      disabled: captureBlocked || !sel || !!problem,
    },
    { id: "addAnyway", label: "Add anyway", visible: !result && noMatch, onClick: addAnyway, disabled: attaching },
    {
      id: "add",
      label: checking ? "Checking…" : attaching ? "Adding…" : "Add to message",
      short: checking || attaching ? undefined : "Add",
      primary: true,
      busy: checking || attaching,
      onClick: () => void addToMessage(),
      disabled: addDisabled,
    },
  ];
  const ctl = (id: string) => toolbar.find((c) => c.id === id)!;
  const ctls = (...ids: string[]) => ids.map(ctl).filter((c) => c.visible !== false);
  // §2b: the rail, left to right - Refine | Capture | View | Session. The View
  // group is hidden on the List tab exactly as today, and stays rendered but
  // disabled when there is no capture yet (OQ-M1). An empty group draws no divider.
  const railGroups: RailGroupDef[] = [
    { id: "refine", label: "Refine", items: ctls("parent", "child") },
    { id: "capture", label: "Capture", items: ctls("editCapture", "captureElement", "capturePage", "captureFull", "addAnyway", "recapture", "addCommand") },
    {
      id: "view",
      label: "View",
      items: tab === "list"
        ? []
        : [
            ctl("zoomOut"),
            { id: "zoom", readout: `${Math.round(zoom * 100)}%`, aria: `Zoom ${Math.round(zoom * 100)}%`, cls: "min-w-12 text-center font-code text-xs text-text-muted", data: "data-zoom" },
            ctl("zoomIn"),
            ctl("fit"),
            ctl("rescan"),
          ],
    },
    { id: "session", label: "Session", items: ctls("copy", "clear") },
  ].filter((g) => g.items.length > 0);

  // §3h: while the editor is open it owns the screen, so the shell gets a
  // DEFINITE height (not just a max) and the stage inside can fill it.
  const container = (desktop
    ? "fixed top-[5dvh] left-1/2 z-50 flex w-[min(1024px,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-border bg-surface text-text-primary shadow-md "
    : "fixed inset-x-0 bottom-0 z-50 flex flex-col overflow-hidden rounded-t-[20px] border-t border-border bg-surface text-text-primary shadow-md ")
    + (editing ? (desktop ? "h-[90dvh]" : "h-[92dvh]") : (desktop ? "max-h-[90dvh]" : "max-h-[92dvh]"));

  // Plan §3.7: the Desktop tab's own control bar takes the action bar's slot -
  // a sticky footer inside the dialog (>=1024px), and on the sheet the bottom
  // rail outside the scroller, so Stop/Start and Add never scroll away.
  const deskLive = desk.status === "live" || desk.status === "starting";
  // Both deskBar actions wait on the same things: nothing to capture or edit,
  // a capture in flight, or a window still being captured.
  const deskActionDisabled = attaching || deskEditingCapture || (!desk.frame && !deskWindowShot) || deskShot?.status === "capturing";
  const deskBar = (
    <div
      data-desktop-controls=""
      className={
        desktop
          // Bounded on the dialog too: the rail scrolls its own column, so a long app
          // list can never take the preview's place.
          ? "sticky bottom-0 z-10 -mx-4 mt-auto flex max-h-[55dvh] flex-wrap items-center gap-2 overflow-hidden border-t border-border bg-surface px-4 py-3"
          // On the sheet this rail is bounded and its own column scrolls, so a long
          // app list can never push the preview out of view. It wraps: the info column
          // takes the full first line (side by side, three buttons squeezed it to one
          // word a line), and Stop/Edit/Add share one row under it.
          : "flex max-h-[45dvh] shrink-0 flex-wrap items-center gap-2 overflow-hidden border-t border-border bg-surface px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      }
    >
      {/* Capped: on a wrapped flex line the rail's max-height cannot shrink this
          column (its content sets the line's cross size), so it caps itself. The
          app list shrinks inside, and the preview above is never pushed away. */}
      <div className={"flex max-h-[28dvh] min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain" + (desktop ? "" : " basis-full")}>
        <span id="selector-picker-hint" className={"text-xs text-text-muted" + (desktop ? "" : " truncate")} data-desktop-hint="">
          {hint}
        </span>
        <span className="truncate font-code text-xs text-text-muted" data-desktop-status="">
          {desktopStatusText(desk)}
        </span>
        <span className="truncate font-code text-xs text-text-muted" data-desktop-geometry="">
          {desktopGeometryText(desk.geometry)}
        </span>
        {/* WANDA: the screen/Space menu sits above the region line it scopes. Only
            once the server listed displays (macOS); a failed list leaves it out. */}
        {!!deskMenu?.groups.length && desk.status !== "unsupported" && (
          <select
            id="picker-capture-screen"
            ref={deskMenuRef}
            aria-label="Capture screen"
            value={deskValue}
            onChange={(e) => chooseDeskOption(e.target.value)}
            onInput={(e) => chooseDeskOption(e.currentTarget.value)}
            className={"my-1 self-start rounded-lg border border-border bg-surface px-2 text-sm text-text-primary" + (desktop ? " min-h-9" : " min-h-11 max-w-full")}
            data-desktop-display=""
          >
            {deskMenu.groups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.options.map((o) => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}
        {/* The chosen Space's windows: pick one, it is captured without switching. */}
        {deskSpace !== null && deskWindows && deskWindows.space === deskSpace && (
          <div
            // The only scroller on this tab, and the part that yields: it shrinks to
            // whatever is left under the preview, down to one row, and scrolls inside.
            className="my-1 flex min-h-11 shrink flex-col gap-1 overflow-y-auto overscroll-contain [flex:1_1_0%]"
            data-desktop-windows={deskWindows.status}
          >
            {deskWindows.status === "loading" && <span className="text-xs text-text-muted">{spaceWindowsLoading(deskSpace)}</span>}
            {deskWindows.status === "unavailable" && (
              <span role="status" className="text-xs text-orange" data-desktop-windows-error="">
                {deskWindows.error}
              </span>
            )}
            {deskWindows.status === "ready" && deskWindows.windows.length === 0 && (
              <span className="text-xs text-text-muted">{spaceWindowsEmpty(deskSpace)}</span>
            )}
            {deskWindows.status === "ready" && deskWindows.windows.length > 0 && (
              <div role="group" aria-label={spaceWindowsHeading(deskSpace)} className="flex flex-col gap-1">
                <span className="text-xs text-text-muted">{spaceWindowsHeading(deskSpace)}</span>
                {deskWindows.windows.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={BTN + " justify-start truncate text-left" + (desktop ? " min-h-8" : " min-h-11")}
                    aria-pressed={deskShot?.window === windowLabel(w) || undefined}
                    onClick={() => void captureDeskWindow(w)}
                    disabled={deskShot?.status === "capturing"}
                    data-desktop-window={w.id}
                  >
                    {windowLabel(w)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* The picked window's capture: progress, done (the image itself is in
            the preview box), or the server's own failure with a retry. */}
        {deskSpace !== null && deskShot && (
          <span role="status" className="my-1 flex flex-wrap items-center gap-2 rounded-lg border border-accent-collaboration px-3 py-1.5 text-sm text-text-primary" data-desktop-space-note="" data-shot={deskShot.status}>
            <span>{spaceShotNote(deskShot)}</span>
            {deskShot.status === "failed" && (
              <button type="button" className={BTN + (desktop ? " min-h-8" : " min-h-11")} onClick={() => deskRetry.current?.()} data-desktop-space-retry="">
                {spaceRecaptureLabel(deskShot.window)}
              </button>
            )}
          </span>
        )}
        {deskDisplayNote && (
          <span className="text-xs text-text-muted" data-desktop-display-note="">
            {deskDisplayNote}
          </span>
        )}
        {/* The region line rides with the controls so Reset never scrolls away on the sheet. */}
        <RegionLine
          region={deskRegion}
          draft={deskDrag.draft}
          desktop={desktop}
          styles={{ btn: BTN, link: LINK }}
          onReset={() => applyDeskRegion(null)}
          unavailable={desk.frame && !deskCanSelect && !deskDisplayNote && !deskRegion ? REGION_UNAVAILABLE : null}
        />
      </div>
      <button
        type="button"
        className={(deskLive ? BTN : BTN_PRIMARY) + (desktop ? " min-h-10" : " min-h-11")}
        onClick={() => (deskLive ? deskStop() : deskStart())}
        disabled={desk.status === "unsupported"}
        data-desktop-toggle=""
      >
        {deskLive ? "Stop" : "Start"}
      </button>
      {/* This tab has one capture method, so Edit is a plain button here (the
          page/list tabs keep their Edit checkbox). It captures, pauses the
          preview and opens the editor; Add stays the one-step path. */}
      <button
        type="button"
        className={BTN + " gap-1.5" + (desktop ? " min-h-10" : " min-h-11")}
        onClick={() => void editDesktop()}
        disabled={deskActionDisabled}
        aria-label="Capture and edit"
        data-desktop-edit=""
      >
        <CaptureIcon name="edit" />
        {deskEditingCapture ? "Capturing…" : "Edit"}
      </button>
      <button
        type="button"
        className={BTN_PRIMARY + (desktop ? " min-h-10" : " min-h-11 flex-1")}
        onClick={() => void appendDesktop()}
        // A window captured from another Space is attachable even with no live frame.
        disabled={deskActionDisabled}
        data-desktop-add=""
      >
        {attaching ? "Adding…" : "Add to message"}
      </button>
    </div>
  );

  // §3i.2 rule 9: one bar, rendered in two places - inside the body scroller on
  // desktop (sticky), and as the scroller's sibling on the sheet (static, no z-index).
  const actionBar = (
    <div ref={stickyRef} data-picker-sticky="" className={desktop ? "sticky bottom-0 z-10 -mx-4 mt-auto flex flex-col gap-2.5 border-t border-border bg-surface px-4 py-3" : "flex shrink-0 flex-col gap-2.5 border-t border-border bg-surface px-4 py-3"}>
    {/* Refine row: Parent/Child act on the locked pick (F1), never on the tag.
        §5: below 1024px this row is gone - the hint moves to Row B and
        Parent/Child move into the rail. */}
    {desktop && (
      <div className="flex flex-wrap items-center gap-2">
        <span id="selector-picker-hint" className="min-w-0 flex-1 text-xs text-text-muted">
          {hint}
        </span>
        <CtlBtn c={ctl("parent")} />
        <CtlBtn c={ctl("child")} />
      </div>
    )}

    {pickMiss && (
      <div data-state="V5" className="rounded-lg border border-orange px-3 py-2.5 text-sm">
        <b className="text-orange">{PICK_MISS_TITLE}</b>
        {pickMiss.slice(PICK_MISS_TITLE.length)}
      </div>
    )}
    {pickError && <ErrorBox view={pickError} />}

    {picked && (
      <div data-state={picked.result.adjusted ? "V3a" : "V3"} className="flex flex-col gap-1.5 rounded-lg border border-border px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-text-muted">Selected</span>
          {/* A shadow pick shows its cross-root path; the measured CSS stays in the field. */}
          <code className="break-all font-code text-sm font-semibold">{picked.result.shadowSelector ?? picked.result.selector}</code>
          <KindBadge selector={picked.result.shadowSelector ?? picked.result.selector} />
          <span className="text-xs text-text-muted">{matchesText(picked.result.matchCount)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
          {picked.result.kind === "structural" ? (
            <span>Works, but may break when layout changes.</span>
          ) : picked.result.kind === "ambiguous" ? null : picked.result.shadowSelector ? (
            <span>
              Recommended: {picked.result.shadowSelector}: a cross-root {">>>"} path, so it stays measurable
              and keeps working when the inner markup moves.
            </span>
          ) : (
            <span>
              Recommended: {picked.result.selector}: stable and measurable.
            </span>
          )}
        </div>
        {(picked.listCaption ?? (pickUnverified(picked.result, picked.point, capture) ? NOT_VERIFIED_OUTSIDE : null)) && (
          <div data-unverified="" className="text-xs text-text-muted">
            {picked.listCaption ?? NOT_VERIFIED_OUTSIDE}
          </div>
        )}
        {picked.result.adjusted && (
          <div data-adjusted="" className="text-xs text-text-primary">
            ⓘ Adjusted to the element actually on top.
          </div>
        )}
        {shadowHostCaption(picked.result) && (
          <div data-shadow-host="" className="text-xs text-text-muted">
            ⓘ {shadowHostCaption(picked.result)}
          </div>
        )}
      </div>
    )}
    {desktop ? (
      <div className="flex flex-wrap justify-end gap-2">
        {ctls("editCapture", "clear", "copy", "recapture", "addCommand", "capturePage", "captureFull", "captureElement", "addAnyway").map((c) => (
          <CtlBtn key={c.id} c={c} />
        ))}
        {/* §1b opt-out, left of the append action: off = the selector line alone. */}
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-text-primary">
          <input
            name="picker-attach-context"
            type="checkbox"
            checked={attachContext}
            onChange={(e) => toggleAttach(e.target.checked)}
            data-picker-attach=""
            className="h-4 w-4 cursor-pointer accent-accent-collaboration"
          />
          Attach a screenshot for context
        </label>
        <CtlBtn c={ctl("add")} />
      </div>
    ) : (
    <>
      {/* Row A (§4a): one horizontal scroller plus the pinned primary. The
          rail bleeds to the sheet's left edge so content slides out of the
          screen edge, and stops 8px short of Add on the right, so the
          primary never sits on top of a clipped button. */}
      <div className="flex items-center gap-2">
        <div className="relative -ml-4 min-w-0 flex-1" data-picker-rail="" data-overflow={railFades}>
          <div
            ref={railRef}
            role="group"
            aria-label="Picker actions"
            // py/-my: overflow-x clips overflow-y, so without vertical
            // padding a focused button's ring would be cut; the negative
            // margin keeps the row height unchanged.
            className="-my-1.5 flex items-center gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain py-1.5 pl-4 pr-1 snap-x snap-proximity [scroll-padding-inline-start:1rem] [scrollbar-width:none] [touch-action:pan-x] [&::-webkit-scrollbar]:hidden"
          >
            {railGroups.map((g, i) => (
              <React.Fragment key={g.id}>
                {i > 0 && <span aria-hidden="true" className="h-6 w-px shrink-0 bg-border" />}
                <RailGroup g={g} />
              </React.Fragment>
            ))}
          </div>
          {(railFades === "start" || railFades === "both") && (
            <span aria-hidden="true" data-rail-fade="start" className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-surface" />
          )}
          {(railFades === "end" || railFades === "both") && (
            <span aria-hidden="true" data-rail-fade="end" className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-surface" />
          )}
        </div>
        <CtlBtn c={ctl("add")} mobile />
      </div>
      {/* Row B (§2c): the hint on one truncated line + the picker's only
          checkbox. §1b opt-out, unchanged behaviour, shorter label. */}
      <div className="flex items-center gap-2">
        <span id="selector-picker-hint" className="min-w-0 flex-1 truncate text-xs text-text-muted">
          {hint}
        </span>
        <label className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2 text-sm text-text-primary">
          <input
            name="picker-attach-context"
            type="checkbox"
            checked={attachContext}
            onChange={(e) => toggleAttach(e.target.checked)}
            data-picker-attach=""
            className="h-4 w-4 cursor-pointer accent-accent-collaboration"
          />
          Attach screenshot
        </label>
      </div>
      </>
    )}
    </div>
  );

  return (
    <>
      <div
        aria-hidden="true"
        data-picker-backdrop=""
        className="fixed inset-0 z-40 bg-black/40"
        onMouseDown={requestClose}
      />
      <div
        ref={dialogRef}
        id="selector-picker"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selector-picker-title"
        data-variant={desktop ? "dialog" : "sheet"}
        className={container}
        style={desktop ? undefined : { paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
      >
        {!desktop && <div aria-hidden="true" className="mx-auto mt-2 h-1 w-10 rounded-sm bg-border" />}
        {/* The tablist picks the capture SOURCE, so it lives in the header, above
            every source's own controls. <1024px it drops to a second row. */}
        <div
          className={"flex border-b border-border py-3 pl-4 pr-16 " + (desktop ? "items-center gap-3" : "flex-col items-stretch gap-2")}
          data-picker-header=""
        >
          <h2 id="selector-picker-title" className="font-display text-lg font-semibold">
            Capture
          </h2>
          {/* Editing: the header is "Capture" and the close X only - no tab switching. */}
          {!editing && (
          <div
            role="tablist"
            aria-label="Capture source"
            // <1024px the tablist fills the header's second row; tabs grow to share it
            // but never shrink below their label, so a narrow row scrolls instead of truncating.
            className={"rounded-lg border border-border p-0.5 " + (desktop ? "inline-flex" : "flex w-full overflow-x-auto")}
            data-picker-tabs=""
          >
            {(["page", "list", "desktop"] as const).map((t, ti, all) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`selector-picker-tab-${t}`}
                aria-selected={tab === t}
                aria-controls={`selector-picker-panel-${t}`}
                // §2a: below 1024px the labels shorten to Page / List / Screen so
                // the header's tab row fits a phone; the full name stays the accessible name (2.5.3).
                // The Desktop tab is "Desktop" / "Screen" visibly, "Desktop screen" always.
                aria-label={t === "desktop" ? "Desktop screen" : desktop ? undefined : t === "page" ? "Pick on page" : "Element list"}
                tabIndex={tab === t ? 0 : -1}
                onClick={() => switchTab(t, true)}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  const other = all[(ti + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length]!;
                  switchTab(other);
                  document.getElementById(`selector-picker-tab-${other}`)?.focus();
                }}
                className={
                  // §6/§8.8: 44px targets on the sheet; the dialog keeps today's 40px row.
                  (desktop ? "min-h-10" : "min-h-11 shrink-0 grow") +
                  " cursor-pointer rounded-[calc(var(--radius-lg)-3px)] px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                  (tab === t ? "bg-teal-soft font-semibold text-text-primary" : "text-text-muted hover:bg-border/30")
                }
              >
                {t === "page" ? (desktop ? "Pick on page" : "Page") : t === "list" ? (desktop ? "Element list" : "List") : desktop ? "Desktop" : "Screen"}
              </button>
            ))}
          </div>
          )}
        </div>

        {/* §3i.2.7: on short sheets the body must scroll, not clip - min-h-0 lets it
            shrink below its content. Desktop keeps the exact class. */}
        <div ref={bodyRef} className={"flex flex-auto flex-col gap-2.5 px-4 pt-3.5 " + (desktop ? "min-h-0 overflow-y-auto" : "min-h-0 overflow-y-auto")} data-picker-body="">
          {/* The selector field, its notes and the browser scan's error belong to
              the browser capture: the Desktop tab (screencapture) has no selector,
              and its own panel reports its own errors. All of it returns on page/list. */}
          {tab !== "desktop" && !editing && (
          <>
          {/* Selector field (A4): typed, pasted, picked or Recent. */}
          <label htmlFor="selector-picker-field" className="text-xs font-semibold text-text-muted">
            Selector
          </label>
          <div className="flex items-center gap-2">
            <input
              id="selector-picker-field"
              ref={fieldRef}
              type="text"
              value={field}
              // onInput as well as onChange (as the switcher search): both
              // carry the same value, and onInput also fires under test DOMs.
              onChange={(e) => onFieldChange(e.target.value)}
              onInput={(e) => onFieldChange(e.currentTarget.value)}
              onKeyDown={(e) => {
                // T20: Escape layers like the List filter (§3j.4). With text it
                // clears the text (a field edit: the old text's probe is
                // aborted, a locked pick dropped) and stops here, so the picker
                // stays. It falls through to the dialog's handler while an IME
                // composes, while the tab list is open (the topmost layer closes
                // first, T15), or with an empty field (then it closes, P3).
                if (e.key !== "Escape" || e.nativeEvent.isComposing || tabOpenRef.current || !field) return;
                e.preventDefault();
                e.stopPropagation();
                onFieldChange("");
              }}
              placeholder="CSS selector or @ref (e.g. [data-testid=send], #id, @e5)"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={noMatch || !!fieldError || undefined}
              aria-describedby="selector-picker-field-note"
              className={
                "min-h-11 min-w-0 flex-1 rounded-lg border bg-surface px-3 font-code text-sm text-text-primary placeholder:font-body placeholder:text-text-muted focus:outline-none focus-visible:border-accent-collaboration focus-visible:ring-2 focus-visible:ring-accent-collaboration/25 " +
                (noMatch || fieldError ? "border-orange" : "border-border")
              }
            />
            <button type="button" className={BTN} onClick={paste}>
              Paste
            </button>
          </div>
          <div id="selector-picker-field-note" className="flex min-h-6 flex-wrap items-center gap-2">
            {sel && !problem && <KindBadge selector={sel} unchecked={typedUnchecked} />}
            {/* §3a.2 D4: the count text is gated on kind !== "ref", so a >>> path's
                count (fetched but never shown before) is visible too. S5/S6 stay CSS-only. */}
            {sel && noteCount && fromPick && <span className="text-xs text-text-muted">{matchesText(knownCount ?? 0)}</span>}
            {/* §3a.1 D4: the live count rides the note (aria-describedby), never the live region. */}
            {sel && noteCount && !fromPick && !problem && liveChecking && <span className="text-xs text-text-muted">Checking…</span>}
            {sel && noteCount && !fromPick && !problem && !liveChecking && knownCount !== null && knownCount > 0 && (
              <span data-live-count="" className="text-xs text-text-muted">
                {matchesText(knownCount)}
                {knownCount > ADVISORY_BOX_CAP && <span data-cap-more="" className="text-text-muted"> {capMoreText(knownCount)}</span>}
              </span>
            )}
            {fieldError && <span className="text-xs text-orange">{fieldError}</span>}
            {!sel && recent && (
              <span className="flex min-w-0 items-center gap-1.5 text-xs text-text-muted">
                Recent
                <button type="button" className={LINK + " min-w-0 truncate font-code"} onClick={() => onFieldChange(recent)} aria-label={`Use recent selector ${recent}`}>
                  {recent}
                </button>
              </span>
            )}
          </div>
          {noMatch && (
            <div data-state="S6" className="text-xs text-orange">
              No element matches selector "{sel}".{" "}
              <span className="text-text-muted">Scan the page again: the DOM may have changed since the snapshot.</span>
            </div>
          )}
          {sel && !fromPick && refusal && (
            <div data-state={refusal.state} className="flex flex-wrap items-center gap-2 rounded-lg border border-orange px-3 py-2 text-sm">
              <b aria-hidden="true" className="text-orange">⚠</b>
              <span>{viewText(refusal)}</span>
              {refusal.state === "T10" ? (
                <button type="button" className={BTN + " ml-auto min-h-8"} onClick={() => void rescan()} disabled={scan.status === "scanning"}>
                  Rescan
                </button>
              ) : (
                <button type="button" className={BTN + " ml-auto min-h-8"} onClick={openTabList}>
                  Pick a tab
                </button>
              )}
            </div>
          )}
          {sel && contentOnlyNotice(sel) && (
            <div role="note" data-ref-notice="" data-notice-kind={kind} className="rounded-lg border border-dashed border-text-muted bg-shell/40 px-3 py-2.5 text-sm">
              <b>Content only.</b> {contentOnlyNotice(sel)}
            </div>
          )}
          {multi && (
            <div data-state="S5" className="flex items-center gap-2 rounded-lg border border-orange px-3 py-2 text-sm">
              <b aria-hidden="true" className="text-orange">⚠</b>
              <span>This selector matches {knownCount} elements. Every match is boxed on the screenshot; the capture takes the first match.</span>
              <button
                type="button"
                className={BTN + " ml-auto min-h-8"}
                onClick={() => {
                  fieldRef.current?.focus();
                  fieldRef.current?.select();
                }}
              >
                Narrow it
              </button>
            </div>
          )}

          {scanError && (
            <ErrorBox view={scanError}>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {scanError.state === "S8d-full" ? (
                  // Never scroll the user's page: they scroll, then scan what is visible.
                  <>
                    <button type="button" className={BTN_PRIMARY + " min-h-9"} onClick={() => void rescan("page")}>
                      Scan visible part
                    </button>
                    <button type="button" className={BTN + " min-h-9"} onClick={() => fieldRef.current?.focus()}>
                      Type a selector
                    </button>
                  </>
                ) : (
                  <button type="button" className={BTN + " min-h-9"} onClick={() => void rescan()}>
                    Retry
                  </button>
                )}
                {scanError.state === "S8a" && <span className="text-xs text-text-muted">You can still type a selector and add it to the message.</span>}
              </div>
            </ErrorBox>
          )}
          </>
          )}

          {/* The view bar holds only browser-capture controls, so the Desktop tab has none. */}
          {tab !== "desktop" && !editing && (
          <div className="flex flex-wrap items-center gap-2" data-picker-view-bar="">
            {/* §2a/§2b: the tab chip sits left of freshness on BOTH branches (it
                is context FOR the capture, so it never goes in the rail). The
                chip, freshness, Rescan and Zoom all act on the browser capture,
                so the Desktop tab (screencapture) shows none of them. */}
            <div className="relative ml-auto">
              <button
                ref={tabTriggerRef}
                type="button"
                aria-haspopup="listbox"
                aria-expanded={tabOpen}
                aria-controls="picker-tab-list"
                aria-label={tabChipLabel(tabRows, chipTab)}
                title={TAB_SWITCH_SIDE_EFFECT}
                onClick={() => (tabOpen ? setTabOpen(false) : openTabList())}
                className={BTN + (desktop ? " min-h-10" : " min-h-11") + " gap-1.5 px-3.5" + (tabPin ? " border-accent-collaboration" : "")}
                data-picker-tab-chip=""
              >
                <span aria-hidden="true" className="text-text-muted">▣</span>
                <span className={desktop ? "" : "font-code"}>
                  {tabChipText(chipTab, desktop)}
                  {desktop && <span aria-hidden="true" className="ml-1 text-text-muted">▾</span>}
                </span>
                {!desktop && <span aria-hidden="true" className="text-text-muted">▾</span>}
              </button>
              {tabOpen && (
                <TabListbox
                  id="picker-tab-list"
                  rows={tabRows}
                  selected={tabPin}
                  loaded={tabsLoaded}
                  focusedUrl={focusedUrl}
                  captureUrl={capture?.pageUrl ?? null}
                  mobile={!desktop}
                  onSelect={selectTab}
                  onRescan={() => void loadTabs()}
                  onClose={() => setTabOpen(false)}
                  triggerRef={tabTriggerRef}
                />
              )}
            </div>
            <span className={"font-code text-xs text-text-muted" + (desktop ? "" : " min-w-0 truncate")} data-freshness="">
              {capture ? `Captured ${freshness}${pageChanged ? "" : " ✓"}` : ""}
            </span>
            {/* §2a: below 1024px Rescan and the zoom group move into the rail, which
                is what makes the view bar one row. They are the same descriptors. */}
            {desktop && (
              <>
                {/* S8a: Scan is off (P2); the error box's Retry is the way back. */}
                <CtlBtn c={ctl("rescan")} />
                {/* Zoom (client-side view only): 44px targets, keyboard + / − / 0 on the screenshot. */}
                <div className={(tab === "list" ? "hidden" : "flex") + " items-center gap-1"} role="group" aria-label="Zoom">
                  <CtlBtn c={ctl("zoomOut")} />
                  <span className="min-w-12 text-center font-code text-xs text-text-muted" data-zoom="" aria-label={`Zoom ${Math.round(zoom * 100)}%`}>
                    {Math.round(zoom * 100)}%
                  </span>
                  <CtlBtn c={ctl("zoomIn")} />
                  <CtlBtn c={ctl("fit")} />
                </div>
              </>
            )}
          </div>
          )}
          {/* S11: the last scan came from a background tab; it clears once a scan of a visible page lands. */}
          {capture?.hidden && tab !== "desktop" && !editing && (
            <div data-tab-not-in-front="" role="note" className="text-xs text-text-muted">
              {TAB_NOT_IN_FRONT_NOTE}
            </div>
          )}
          {/* The list's previews are cut from the same picture, so it shows there too. */}
          {(capture?.warning || willSkip) && tab !== "desktop" && !editing && (
            <div data-scan-warning="" role="note" className="text-xs font-semibold text-orange">
              {[capture?.warning, willSkip].filter(Boolean).join(" ")}
            </div>
          )}
          {capture && tab === "page" && !editing && pageCutOff(capture) && (
            <div data-cut-off="" className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
              <span>{CUT_OFF_TEXT}</span>
              {/* OQ-16: "Scan", not "Capture" (the footer's Capture buttons take see
                  screenshots). The accessible name starts with the visible label
                  (WCAG 2.5.3 label in name). */}
              <button
                type="button"
                className={BTN + " min-h-9"}
                onClick={() => void rescan("full")}
                disabled={scan.status === "scanning"}
                aria-label="Scan full page to pick below the fold"
              >
                Scan full page
              </button>
            </div>
          )}

          {/* The screenshot: pointer-first pick surface (role=application, spec §8).
              Shown on the page tab only, but kept mounted on the others so the
              capture, pick and zoom survive a trip to List or Desktop. */}
          {// §3h: the editor takes the preview's place while it is open (it wins over the result).
          editing ? (
            <div className="flex min-h-0 flex-auto flex-col" data-picker-editor="">
              <CaptureEditor
                cancelRef={editorCancelRef}
                original={editing.data}
                marks={deskEdit ? deskEditMarks : editedMarks}
                onMarksChange={deskEdit ? setDeskEditMarks : setEditedMarks}
                onCancel={() => {
                  closeEditor();
                  announce("Editing cancelled; the capture is unchanged.");
                }}
                onDone={(saved: CaptureSave) => {
                  // A desktop capture is appended here (there is no page result box
                  // to swap): the EDITED path, then the same edited line the page
                  // tab adds. Done with no marks kept the original path.
                  if (deskEdit) {
                    const fromWindow = deskEditWindow;
                    closeEditor();
                    const message = fromWindow
                      ? desktopWindowMessage(fromWindow.display, fromWindow.space, fromWindow.app, saved.path)
                      : desktopMessage(deskRegionRef.current, deskDisplayRef.current, null, saved.path);
                    onAppend(saved.unchanged ? message : `${message}\n${editedLine(saved.marks)}`, "image");
                    announce("Edits saved.");
                    return;
                  }
                  const source = editing;
                  closeEditor();
                  // Done with no marks kept the original: it is not an edited capture.
                  setEditSource(source && !saved.unchanged ? { data: source.data, marks: saved.marks } : null);
                  // §3c: swap the shown capture, keeping the payload size suffix.
                  setResult((r) =>
                    r ? { ...r, data: { ...r.data, path: saved.path, url: saved.url, marker: saved.marker }, caption: saved.caption ?? r.caption } : r,
                  );
                  announce("Edits saved.");
                }}
                announce={announce}
                shout={shout}
              />
            </div>
          ) : (
          scan.status !== "error" && (
            <div
              className={(tab === "page" ? "flex" : "hidden") + " relative min-h-40 flex-auto flex-col"}
              data-picker-frame=""
              id="selector-picker-panel-page"
              role="tabpanel"
              aria-labelledby="selector-picker-tab-page"
            >
            <div
              ref={regionRef}
              role="application"
              tabIndex={0}
              aria-label="Page screenshot. Use the arrow keys to change element, Enter to pick, use the Element list, or type a selector."
              aria-busy={scan.status === "scanning" || undefined}
              aria-describedby="selector-picker-hint"
              data-picker-region=""
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              onPointerLeave={(e) => {
                if (e.pointerType === "mouse") setGhost(null);
                if (e.pointerType === "mouse" && !picked) {
                  hoverRef.current = null;
                  setHover(null);
                }
              }}
              onClick={onClick}
              onKeyDown={onRegionKey}
              onFocus={onRegionFocus}
              onContextMenu={(e) => {
                if (touch.current) e.preventDefault();
              }}
              className={
                // The image viewport is the only scroller (nested scroll, v3.4):
                // flex-auto (basis = image height) + min-h-0 inside the bounded dialog; overscroll-contain
                // stops wheel chaining; touch-action none so one finger pans and
                // two fingers pinch THIS image (handled in the pointer code).
                "relative min-h-0 flex-auto select-none overflow-auto overscroll-contain rounded-lg border border-border bg-shell [touch-action:none] [-webkit-touch-callout:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                (panning ? "cursor-grabbing" : !ready ? "cursor-not-allowed" : "cursor-crosshair")
              }
            >
              {ready ? (
                <div className="relative" style={{ width: `${zoom * 100}%` }} data-picker-canvas="">
                  <img
                    ref={imgRef}
                    src={ready.capture.url}
                    alt=""
                    draggable={false}
                    onLoad={measure}
                    className="pointer-events-none block h-auto w-full"
                  />
                  {box && (
                    <div
                      ref={boxRef}
                      data-picker-box={picked ? "locked" : "hover"}
                      className={
                        "pointer-events-none absolute rounded-sm outline outline-2 outline-accent-collaboration " +
                        (picked
                          ? "outline-offset-2 shadow-[0_0_0_5px_var(--color-surface),0_0_0_9999px_rgb(0_0_0/0.25)]"
                          : "bg-accent-collaboration/10 shadow-[0_0_0_3px_var(--color-surface)]")
                      }
                      style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                    />
                  )}
                  {picked && ghost && ghostBox && (
                    <div
                      aria-hidden="true"
                      data-picker-box="ghost"
                      className="pointer-events-none absolute rounded-sm outline-1 outline-dashed outline-accent-collaboration"
                      style={{ left: ghostBox.left, top: ghostBox.top, width: ghostBox.width, height: ghostBox.height }}
                    />
                  )}
                  {/* §3a.2: one equal dashed box per on-image match, no fill/mask/tag. */}
                  {advisory.map((b, n) => (
                    <div
                      key={n}
                      aria-hidden="true"
                      data-picker-box="advisory"
                      className="pointer-events-none absolute rounded-sm outline-1 outline-dashed outline-accent-collaboration shadow-[0_0_0_3px_var(--color-surface)]"
                      style={{ left: b.left, top: b.top, width: b.width, height: b.height }}
                    />
                  ))}
                  {box && tagText && (
                    <div
                      ref={tagRef}
                      data-picker-tag=""
                      aria-hidden="true"
                      className="pointer-events-none absolute whitespace-nowrap rounded-sm bg-text-primary px-1.5 py-0.5 font-code text-[11px] text-surface"
                      style={{ left: box.left, top: box.top }}
                    >
                      {tagText}
                    </div>
                  )}
                  {aim && imgRef.current && (
                    <>
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute -ml-5 -mt-5 h-10 w-10 rounded-full border-2 border-white/85 bg-black/20"
                        style={{ left: aim.x - imgRef.current.getBoundingClientRect().left, top: aim.y - imgRef.current.getBoundingClientRect().top }}
                      />
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute -ml-1 -mt-1 h-2.5 w-2.5 rounded-full border-2 border-accent-collaboration bg-surface"
                        style={{ left: aim.x - imgRef.current.getBoundingClientRect().left, top: aim.y - AIM_OFFSET - imgRef.current.getBoundingClientRect().top }}
                      />
                    </>
                  )}
                </div>
              ) : (
                <div data-state="V1" className="aspect-[16/10] w-full motion-safe:animate-pulse" />
              )}
            </div>
            {pageChanged && <PageChangedNote className="absolute inset-x-2.5 top-2.5" onRescan={() => void rescan()} />}
            </div>
          ))}

          {tab === "list" && scan.status !== "error" && (
            <div
              id="selector-picker-panel-list"
              role="tabpanel"
              aria-labelledby="selector-picker-tab-list"
              className={"flex flex-auto flex-col gap-2 " + (desktop ? "min-h-40" : "min-h-0")}
              data-picker-list-panel=""
            >
              <div className="flex flex-wrap items-center gap-2">
                {/* §3j.1: only when the list has rows - never above the empty state or the capture box. */}
                {listModel && listModel.options.length > 0 && (
                  <div className={"flex items-center gap-1 " + (desktop ? "min-w-0 flex-1" : "w-full")}>
                    {desktop && (
                      <label htmlFor="selector-picker-filter" className="shrink-0 text-xs font-semibold text-text-muted">
                        Filter elements
                      </label>
                    )}
                    {!desktop && <label htmlFor="selector-picker-filter" className="sr-only">Filter elements</label>}
                    <input
                      ref={filterRef}
                      id="selector-picker-filter"
                      type="search"
                      value={filterText}
                      placeholder={desktop ? undefined : "Filter elements"}
                      onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
                      aria-controls="selector-picker-listbox"
                      aria-describedby="selector-picker-hint"
                      onKeyDown={(e) => {
                        // §3j.4: Escape clears the text and must not reach the dialog's close
                        // handler; with empty text it closes as today, so it propagates.
                        // T20: an open tab list is the topmost layer, so it closes first.
                        if (e.key === "Escape") {
                          if (!filterText || tabOpenRef.current || e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setFilterText("");
                          setFilterQuery("");
                          return;
                        }
                        if (e.key === "ArrowDown" || e.key === "Enter") {
                          e.preventDefault();
                          listRef.current?.focus();
                        }
                        if (e.key === "ArrowUp") e.preventDefault();
                      }}
                      className="min-h-10 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 text-sm text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
                      data-picker-filter=""
                    />
                    {filterText && (
                      <button
                        type="button"
                        aria-label="Clear filter"
                        onClick={() => {
                          setFilterText("");
                          setFilterQuery("");
                          filterRef.current?.focus();
                        }}
                        className={BTN + " h-11 w-11 shrink-0 justify-center p-0"}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  aria-pressed={showAll}
                  onClick={() => setShowAll((v) => !v)}
                  className={BTN + " min-h-10" + (showAll ? " border-accent-collaboration bg-teal-soft" : "")}
                >
                  Show all elements
                </button>
              </div>
              {pageChanged && <PageChangedNote onRescan={() => void rescan()} />}
              {!listModel || !capture ? (
                <div data-state="V1" aria-busy="true" className="flex min-h-40 items-center justify-center rounded-lg border border-border text-sm text-text-muted motion-safe:animate-pulse">
                  Capturing the page…
                </div>
              ) : listModel.options.length === 0 && !filterActive ? (
                <div data-list-empty="" className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2.5 text-sm text-text-muted">
                  <span>{listEmptyText(pageCutOff(capture) ? "page" : "full")}</span>
                  {!showAll && (
                    <button type="button" className={BTN + " min-h-9"} onClick={() => setShowAll(true)}>
                      Show all elements
                    </button>
                  )}
                  {pageCutOff(capture) && (
                    <button type="button" className={BTN + " min-h-9"} onClick={() => void rescan("full")} aria-label="Scan full page to pick below the fold">
                      Scan full page
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {(listModel.capped || pageCutOff(capture) || (filterActive && listModel.options.length > 0)) && (
                    <div data-list-note="" className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                      {/* §3i.2.5: fold to one line on short sheets - the button stays on that line, never hidden. */}
                      <span className="[@media(max-height:900px)]:line-clamp-1">
                        {filterActive
                          ? `${fmt(listModel.total)} of ${fmt(unfilteredTotal)} elements match.`
                          : listModel.capped ? listCapNotice(listModel, showAll) : LIST_VISIBLE_NOTE}
                      </span>
                      {pageCutOff(capture) && !filterActive && (
                        <button type="button" className={BTN + " min-h-9"} onClick={() => void rescan("full")} disabled={scan.status === "scanning"} aria-label="Scan full page to pick below the fold">
                          Scan full page
                        </button>
                      )}
                    </div>
                  )}
                  {/* Sheet: the preview strip keeps its fixed height and only the list scrolls;
                      the floor is the preview plus a usable list, so the listbox keeps its 176px
                      minimum and the panel scrolls when the sheet is shorter than that. */}
                  <div
                data-picker-list-wrap=""
                className={"flex flex-auto gap-3 " + (desktop ? "min-h-0 flex-row" : "min-h-[312px] flex-col")}
              >
                  {!desktop && (
                    <ListPreview capture={capture} url={ready!.capture.url} node={previewI === null ? null : (nodeByI.get(previewI) ?? null)} sheet dimmed={false} />
                  )}
                  <ElementList
                    model={listModel}
                    listRef={listRef}
                    pickedI={picked?.result.i ?? null}
                    selectors={selectors}
                    disabled={pickBusy}
                    onPick={(item) => void pickFromList(item)}
                    onNeedSelectors={(is) => void requestSelectors(is)}
                    onPreviewChange={queuePreview}
                    resetKey={clearSeq}
                    desktop={desktop}
                    onExitToFilter={() => filterRef.current?.focus()}
                    filteredEmpty={
                      filterActive && listModel.options.length === 0
                        ? { query: deferredQuery.trim(), onClear: () => { setFilterText(""); setFilterQuery(""); filterRef.current?.focus(); }, onShowAll: () => setShowAll(true) }
                        : undefined
                    }
                  />
                  {desktop && (
                    <ListPreview capture={capture} url={ready!.capture.url} node={previewI === null ? null : (nodeByI.get(previewI) ?? null)} sheet={false} dimmed={false} />
                  )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* The browser capture's own notices: never on the Desktop tab (screencapture). */}
          {tab !== "desktop" && captureError && <ErrorBox view={captureError} />}
          {/* §4 T4: a tab switch with a capture loaded never auto-rescans; the
              banner offers Rescan (primary) or Keep. A locked pick survives both. */}
          {tab !== "desktop" && tabStale && capture && (
            <div data-state="T4" className="flex flex-wrap items-center gap-2 rounded-lg border border-orange bg-surface px-3 py-2 text-sm text-text-primary">
              <b aria-hidden="true" className="text-orange">⚠</b>
              <span>{staleTabBanner(captureTab?.index ?? null, captureTab?.titleFragment ?? null, nowTab)}</span>
              <button type="button" className={BTN_PRIMARY + " ml-auto min-h-8"} onClick={() => void rescan()} disabled={scan.status === "scanning"}>
                Rescan
              </button>
              <button type="button" className={BTN + " min-h-8"} onClick={() => setTabStale(false)}>
                Keep
              </button>
            </div>
          )}
          {/* §4 T5/T6/T7/T9: the pin can't be trusted, or the browser can't be
              switched. The verbatim CLI detail rides in muted text (house rule). */}
          {tab !== "desktop" && tabError && !(tabError.title === BROWSER_UNREACHABLE_TITLE && browserBoxShown) && (
            <div data-state="T5" className="rounded-lg border border-orange px-3 py-2.5 text-sm">
              <div className="font-semibold text-orange">{tabError.title}</div>
              {tabError.detail && <div className="mt-1 break-words font-code text-xs text-text-muted">{tabError.detail}</div>}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button type="button" className={BTN + " min-h-9"} onClick={openTabList}>
                  Pick a tab
                </button>
                <button type="button" className={LINK} onClick={() => setTabError(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {tab === "desktop" && (
            <div
              id="selector-picker-panel-desktop"
              role="tabpanel"
              aria-labelledby="selector-picker-tab-desktop"
              // When the dialog is short the panel itself scrolls (never the preview
              // box): the preview keeps its ratio and the list keeps its floor.
              // Kept MOUNTED while the editor is open and only hidden: the region,
              // the stream state and the window list survive the edit. Unmounted, it
              // would also take height from the editor and put the privacy banner
              // over the discard confirm (a real click hit the banner, not Discard).
              className={(editing ? "hidden" : "flex") + " min-h-0 flex-auto flex-col gap-2 overflow-y-auto overscroll-contain"}
              data-picker-desktop-panel-scroller=""
              data-picker-desktop-panel=""
            >
              {/* The warning renders before the stream can start: the effect that
                  opens it runs after mount, so this is always on screen first. */}
              <div
                role="note"
                data-desktop-privacy=""
                // On the sheet the warning comes after the preview (order-last, DOM
                // order unchanged): a tiny screen must show the preview whole first,
                // and the panel scrolls to the warning.
                className={"flex shrink items-start gap-2 rounded-lg border border-dashed border-text-muted bg-shell/40 px-3 py-2.5 " + (desktop ? "text-sm" : "order-last text-xs")}
              >
                <b aria-hidden="true" className="text-orange">⚠</b>
                <span>
                  {DESKTOP_PRIVACY}
                  {deskMenu?.hasOtherSpaces && <span className="mt-1 block" data-desktop-spaces-privacy="">{DESKTOP_SPACES_PRIVACY}</span>}
                </span>
              </div>

              <div
                ref={deskViewRef}
                // A fixed 16:10 box (capped at min(60vh, 480px) tall via its width)
                // so the layout never jumps between the placeholder and a frame.
                // Focusable only once there is a picture to select on; the label
                // carries the keyboard alternative to dragging.
                tabIndex={desk.frame ? 0 : undefined}
                role={desk.frame ? "application" : undefined}
                aria-label={
                  desk.frame
                    ? deskCanSelect
                      ? "Desktop preview. Drag to capture a region, or press Enter, then arrow keys to move, Shift+arrow keys to resize, Enter to apply, Escape to cancel."
                      : desk.geometry.region
                        ? "Desktop preview."
                        : `Desktop preview. ${REGION_UNAVAILABLE}`
                    : undefined
                }
                data-desktop-view=""
                data-region-editing={deskDrag.editing ? "" : undefined}
                onPointerDown={(e) => deskDrag.onPointerDown(e, deskImgRef.current)}
                onPointerMove={deskDrag.onPointerMove}
                onPointerUp={deskDrag.onPointerUp}
                onPointerCancel={deskDrag.onPointerCancel}
                onKeyDown={deskDrag.onKeyDown}
                className={
                  // Never shrinks and keeps its 16:10 ratio in every viewport: the app
                  // list below gives up its height instead, so the preview is whole.
                  "relative mx-auto aspect-[16/10] w-full shrink grow-0 basis-auto max-h-[min(48vh,480px)] " + (desktop ? "min-h-[180px] " : "min-h-[120px] ") + "max-w-[calc(min(48vh,480px)*1.6)] touch-none select-none overflow-hidden rounded-lg border border-border bg-shell focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                  (deskCanSelect ? "cursor-crosshair" : desk.frame && !desk.geometry.region ? "cursor-not-allowed" : "")
                }
              >
                {desk.frame ? (
                  // Heartbeats never replace this image; only a new frame does.
                  <img
                    ref={deskImgRef}
                    src={desk.frame.dataUrl}
                    alt={`Desktop frame ${desk.frame.seq}`}
                    data-desktop-frame=""
                    data-stale={desk.stale ? "" : undefined}
                    draggable={false}
                    className={"pointer-events-none h-full w-full object-contain motion-safe:transition-opacity " + (desk.stale ? "opacity-50" : "")}
                  />
                ) : desk.status === "starting" || desk.status === "live" ? (
                  // Only a stream that can still deliver a frame pulses: unsupported
                  // (non-macOS) and error states never spin.
                  <div data-state="V1" className="h-full w-full motion-safe:animate-pulse" />
                ) : (
                  <div aria-hidden="true" className="h-full w-full" />
                )}
                {/* The window captured from another Space IS the preview: shown over
                    the live picture (which stays on the current Space) until another
                    option is chosen. */}
                {deskWindowShot && (
                  <div className="absolute inset-0 flex flex-col bg-shell" data-desktop-window-preview="">
                    <img
                      src={deskWindowShot.url}
                      alt={`${deskWindowShot.window} on space ${deskWindowShot.space}`}
                      draggable={false}
                      className="pointer-events-none min-h-0 flex-1 object-contain"
                    />
                    <span className="truncate px-2 py-1 text-center text-xs text-text-muted">
                      {windowPreviewCaption(deskWindowShot.space, deskWindowShot.window)}
                    </span>
                  </div>
                )}
                <RegionSelection box={deskDrag.selectionBox(deskViewRef.current, deskImgRef.current)} region={deskDrag.draft} />
                {desk.stale && desk.frame && (
                  <span data-desktop-stale="" className="absolute inset-x-0 bottom-0 bg-surface/70 px-3 py-1.5 text-center text-xs font-semibold text-text-primary">
                    Waiting for the new region…
                  </span>
                )}
                {desk.status === "stopped" && (
                  <span data-desktop-stopped="" className="absolute inset-x-0 top-0 bg-surface/70 px-3 py-1.5 text-center text-xs font-semibold text-text-primary">
                    {desktopStatusText(desk)}
                  </span>
                )}
              </div>

              {(() => {
                const view = desktopErrorView(desk);
                return view ? <ErrorBox view={view} /> : null;
              })()}
            </div>
          )}

          {tab !== "desktop" && !editing && result && verdict && (
            <div data-state={verdict.kind === "match" ? "S7" : verdict.kind === "mismatch" ? "S7m" : "S7c"} className="grid grid-cols-[120px_1fr] gap-3 rounded-lg border border-border p-2.5">
              <img src={result.data.url} alt="Capture result" className="max-h-24 w-full rounded-md border border-border object-contain" />
              <div className="flex min-w-0 flex-col gap-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  {result.selector && <KindBadge selector={result.selector} />}
                  {verdict.kind === "match" && (
                    <span className="rounded-sm border border-accent-collaboration bg-teal-soft px-1.5 py-0.5 font-code font-semibold">✓ MATCH</span>
                  )}
                  {verdict.kind === "mismatch" && (
                    <span className="rounded-sm border border-orange bg-surface px-1.5 py-0.5 font-code font-semibold text-orange">✕ MISMATCH</span>
                  )}
                  {verdict.kind === "content" && <span className="text-text-muted">Content only · no size check</span>}
                  {verdict.kind === "page" && <span className="text-text-muted">{result.kind === "full" ? "Full page" : "Page"} capture · no size check</span>}
                  {editSource && (() => {
                    // §9: the badge carries the mark count - "✎ EDITED · 2 marks".
                    const n = markCount(editSource.marks);
                    const unit = n === 1 ? "mark" : "marks";
                    return (
                      <span data-picker-edited="" aria-label={`edited, ${n} ${unit}`} className="rounded-sm border border-accent-collaboration bg-teal-soft px-1.5 py-0.5 font-code font-semibold">
                        ✎ EDITED · {n} {unit}
                      </span>
                    );
                  })()}
                </div>
                <div className="truncate rounded-sm bg-shell px-1.5 py-0.5 font-code" title={result.data.marker}>
                  {result.data.marker}
                </div>
                {result.caption && (
                  <div data-picker-edit-caption="" className="text-text-muted">
                    {result.caption}
                  </div>
                )}
                {result.data.warning && (
                  <div data-result-warning="" className="font-semibold text-orange">
                    {result.data.warning}
                  </div>
                )}
                {verdict.kind !== "mismatch" && jpegCaption(result.data) && (
                  <div data-picker-jpeg="" className="text-text-muted">
                    {jpegCaption(result.data)}
                  </div>
                )}
                {/* §3d/D11: every live result can be edited; an edited one reopens on
                    the original with its marks (Edit again), a plain one starts empty. */}
                {verdict.kind !== "mismatch" && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => openEditor(editSource ?? { data: result.data, marks: { marks: [] } })}
                      className="min-h-11 cursor-pointer rounded-lg border border-border px-2.5 text-sm text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
                      {...(editSource ? { "data-picker-edit-again": "" } : { "data-picker-edit-image": "" })}
                    >
                      {editSource ? "Edit again" : "Edit image"}
                    </button>
                  </div>
                )}
                {(verdict.kind === "match" || verdict.kind === "mismatch") && (
                  <div className="font-code text-text-muted">
                    rect {verdict.rect.w}×{verdict.rect.h} at dpr {verdict.dpr} → expected {verdict.expected.w}×{verdict.expected.h} px, got {verdict.got.w}×{verdict.got.h} px
                  </div>
                )}
                {verdict.kind === "mismatch" && (
                  <div className="text-orange">
                    <b>This capture is void.</b> Re-capture instead of reasoning on it.
                  </div>
                )}
              </div>
            </div>
          )}
          {/* L1 (v3.3): refine row + selected card + actions stay visible in one
              sticky block while the screenshot scrolls under them. */}
          {desktop && !editing && (tab === "desktop" ? deskBar : actionBar)}
        </div>

        {!desktop && !editing && (tab === "desktop" ? deskBar : actionBar)}

        {/* Last in DOM so Tab reaches it last (flow §4); shown top-right. */}
        <button
          type="button"
          aria-label="Close"
          onClick={requestClose}
          className={"absolute right-3 h-11 w-11 cursor-pointer rounded-lg border border-border text-text-muted hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " + (desktop ? "top-1.5" : "top-4")}
        >
          ✕
        </button>
        <div role="status" aria-live="polite" className="sr-only" data-picker-live="">
          {live}
        </div>
        <div role="alert" className="sr-only" data-picker-alert="">
          {alert}
        </div>
      </div>
    </>
  );
}

