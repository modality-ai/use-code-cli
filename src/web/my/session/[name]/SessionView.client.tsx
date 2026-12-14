"use client";

import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { normalizeText } from "../../../../lib/output/format";
import MdContent from "../../../../lib/ui/molecules/MdContent";
import type { SessionData } from "./session-data";
import { onlineEmoji, statusEmoji } from "./store";
import { errorStatus, parseStatus } from "../../../../lib/chat-status";
import ChatInput from "./ChatInput.client";
import RunningIndicator from "./RunningIndicator.client";
import OptimisticEntryRow, {
  type OptimisticEntry,
} from "./OptimisticEntry.client";
import ContextBar, { type BarState } from "./ContextBar.client";
import BlockThinking from "../../../../lib/web/blocks/BlockThinking";
import { ToolBlock } from "../../../../lib/web/blocks/registry";
import { connectSseStream } from "../../sse-stream";
import {
  type PeerSummary,
  hydrateCurrentPeer,
  isCurrent,
  middleTruncate,
  recallPeers,
  rememberPeers,
  useNow,
  usePeerSessions,
} from "./project-sessions";
import {
  classifyWaiting,
  waitingFull,
  waitingSummary,
} from "../../../../lib/waiting-text";
import SwitcherStrip from "./SwitcherStrip.client";
import LayoutScreen from "../../../../lib/web/layout-screen";
import type { LayoutDocument } from "../../../../lib/layout/types";
import SessionSwitcher from "./SessionSwitcher.client";
import { ProjectLine, useSwitcherShortcuts } from "./SwitcherNav.client";
import { RENDER_BATCH, entryKey, windowStart } from "./transcript-window";

/** Mobile h1 budget: at 390px, 12 chars at text-xl (~110px) leaves room for
 *  the remaining header controls beside the session name. */
export const H1_MOBILE_MAX = 12;

/** Layout effect in the browser, plain effect during SSR (no warning). */
const useIsoLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** "Auto-scroll to bottom" preference, carried across in-place session switches
 *  (a remount would otherwise reset the checkbox to its default). */
let autoScrollOn = true;

/** Tests: start each case from a fresh page load. */
export function forgetAutoScroll(): void {
  autoScrollOn = true;
}

// rAF is absent in SSR and some test DOMs — keep the throttling where it
// exists, but fall back to a macrotask elsewhere.
const scheduleFrame = (cb: () => void): number =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(() => cb())
    : (setTimeout(cb, 0) as unknown as number);
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  else clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

/** Breathing room between the fixed bottom bar and the last row above it.
 *  Shared by the content's bottom padding and the scroll target below, so the
 *  two mechanisms cannot drift apart. */
const BOTTOM_BAR_GAP = 8;

/**
 * The flow-content tail of the transcript column: rows in render order, with
 * the running indicator (and Interrupt) last. The fixed bottom bar is also a
 * child of the column but is out of flow, so it is deliberately not selected.
 */
const TAIL_SELECTOR = "[data-entry-key], [data-optimistic], [data-running-row]";

/**
 * Scroll so the column above the fixed bottom bar ends just clear of it.
 *
 * "Scroll to the bottom" is bar-aware only as far as the content's
 * `padding-bottom` has caught up with the bar's height, and that padding lands
 * a frame after a resize. Measuring the bar here makes every call correct on
 * its own frame: the bar can grow or shrink and the last row is never covered.
 *
 * The target is the column's last flow row, not the last entry: optimistic
 * sends and the running indicator follow the transcript, so aiming at the last
 * entry would push them under the bar instead.
 */
function scrollToBottom(
  content: HTMLElement | null,
  bar: HTMLElement | null,
  now = false
): void {
  const run = () => {
    const rows = content?.querySelectorAll<HTMLElement>(TAIL_SELECTOR);
    const last = rows && rows.length > 0 ? rows[rows.length - 1]! : null;
    if (!last) {
      window.scrollTo({ top: document.documentElement.scrollHeight });
      return;
    }
    const barHeight = bar?.offsetHeight ?? 0;
    const bottom = last.getBoundingClientRect().bottom + window.scrollY;
    const landing = window.innerHeight - barHeight - BOTTOM_BAR_GAP;
    window.scrollTo({ top: Math.max(0, bottom - landing) });
  };
  // The 300ms delay covers entries that render late; a landing right after a
  // commit (follow) has its rows already and must not lag a frame behind.
  if (now) run();
  else setTimeout(run, 300);
}

// Client-side view for one session, Next.js style: page.tsx imports this
// 'use client' component. The server renders the initial transcript; this
// hydrates it and streams live SSE updates + chat (previously client.ts).

interface Entry {
  role?: string;
  html?: string;
  text?: string;
  tools?: any[];
  thinking?: string;
  hasThinking?: boolean;
  /** The step was aborted: the text ends early, the rest was never generated. */
  truncated?: boolean;
  id?: number;
}

interface BootProps {
  name: string;
  initial?: SessionData | null;
  /** The active layout, from the server for the layout renderer. */
  layout?: LayoutDocument;
  layoutError?: string;
}

export function label(e: Entry, hero?: string | null): string {
  if (e.role === "user") return "❯ You";
  if (e.role === "system") return "📋 Recap";
  const name = normalizeText(hero);
  return name ? `⏺ Agent ( ${name} )` : "⏺ Agent";
}

/** Plain-text preview of an entry's message for the pinned one-line row. */
export function decodeHtmlText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCharCode(Number(code))
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function teaserOf(e: Entry): string {
  const source = e.text != null ? String(e.text) : decodeHtmlText(e.html || "");
  return source.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Entry payload: body + tool folds, shared by the transcript and the
    context chip's expand panel (must never change outer layout). */
function EntryBody({
  e,
  sessionName,
  entryId,
}: {
  e: Entry;
  sessionName?: string;
  entryId?: number;
}) {
  const showThinking = e.hasThinking === true || e.thinking !== undefined;
  return (
    <>
      {showThinking && (
        <BlockThinking
          thinking={e.thinking}
          sessionName={sessionName}
          entryId={entryId}
        />
      )}

      {e.html ? (
        <MdContent
          html={e.html}
          className="entry-body md-content max-w-none pl-4"
        />
      ) : e.text ? (
        <div className="entry-body pl-4 whitespace-pre-wrap">{e.text}</div>
      ) : null}

      {e.truncated && (
        <div
          className="text-text-muted pl-4 text-xs italic"
          data-truncated="true"
        >
          ⏹ stopped here - the rest of this turn was not generated
        </div>
      )}

      {Array.isArray(e.tools) &&
        e.tools.map((t, i) => (
          <ToolBlock key={i} tool={t} sessionName={sessionName} />
        ))}
    </>
  );
}

/**
 * One transcript entry, rendered plain: entries scroll untouched (natural
 * heights, no sticky, no collapse) — the pinned context indicator lives in
 * the container's sticky bar below.
 */
const Entry = memo(function Entry({
  e,
  sessionName,
  entryId,
  hero,
  dataKey,
}: {
  e: Entry;
  sessionName?: string;
  entryId?: number;
  hero?: string | null;
  /** Stable row key, exposed for scroll anchoring when older rows mount. */
  dataKey?: string;
}) {
  return (
    <div
      className="entry mb-2"
      data-role={e.role || ""}
      data-entry-key={dataKey}
    >
      <div
        className={
          "relative font-semibold " +
          (e.role === "user"
            ? " text-accent-collaboration"
            : e.role === "system"
              ? " text-text-muted italic"
              : " text-text-primary")
        }
      >
        {label(e, hero)}
      </div>
      <EntryBody e={e} sessionName={sessionName} entryId={entryId} />
    </div>
  );
});

/**
 * Context-bar detection (was updateStuck): the most recent user entry that has
 * fully scrolled past the container's padding edge feeds the sticky indicator
 * React state. Guarded set — the post-paint effect runs every render.
 */

/** The subset of an element's scroll metrics the follow rules need. */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Slack (px) under which the transcript counts as "at the bottom". */
export const PIN_SLACK = 80;

/**
 * Whether new entries should scroll the transcript down to them.
 *
 * Only the user's own scrolling changes the answer: they stay pinned while at
 * (or near) the bottom, and reading history releases it until they scroll back
 * down or ask for the bottom explicitly. A programmatic scroll never reaches
 * here - SessionView only calls this for input-caused scrolls - so content
 * growing above the reader can't be mistaken for scrolling up.
 */
export function followScroll(m: ScrollMetrics): boolean {
  const slack = m.scrollHeight - m.scrollTop - m.clientHeight;
  return slack < PIN_SLACK;
}

export function updateBar(
  root: HTMLElement | null,
  entries: Entry[],
  last: BarState
): BarState {
  if (!root) return null;
  // The scrollable thing: the transcript block scrolls and the page never
  // moves, so everything below keys on its scrollTop and compares rows against
  // its top (offsetTop is measured from an offset parent the scroll never
  // moves). Null when there is no block to find (a bare render in tests).
  const block =
    typeof root.closest === "function"
      ? root.closest<HTMLElement>("#message-window")
      : null;
  const blockTop = block?.getBoundingClientRect().top ?? 0;
  // Throttle guard: skip DOM reads entirely when scroll position is unchanged
  // since the last pass (common during momentum/programmatic no-ops).
  const scrollY = block
    ? block.scrollTop
    : typeof window !== "undefined"
      ? window.scrollY
      : 0;
  const cache =
    (root as any).__barCache ||
    ((root as any).__barCache = {
      scrollY: -1,
      els: null as NodeList | null,
      len: -1,
      entries: null as Entry[] | null,
    });
  if (
    cache.scrollY === scrollY &&
    cache.len === entries.length &&
    cache.entries === entries
  )
    return last;
  cache.scrollY = scrollY;
  // An entry is "fully scrolled past" once its bottom is at/above the top of
  // what scrolls: the transcript block, or the viewport when there is none.
  const edge = block ? blockTop : 0;
  if (!cache.els || cache.entries !== entries || cache.len !== entries.length) {
    // Transcript rows only. The RunningIndicator and optimistic rows reuse the
    // .entry class for its CSS wrap rules; counting them shifted the index
    // pairing with `entries` (an optimistic "user" row hid the bar).
    cache.els = root.querySelectorAll<HTMLElement>(".entry[data-entry-key]");
    cache.len = entries.length;
    cache.entries = entries;
  }
  const els = cache.els as NodeListOf<HTMLElement>;
  let candidate = -1;
  for (let i = 0; i < els.length; i++) {
    const el = els.item(i);
    if (!el) continue;
    if ((entries[i]?.role || el.dataset.role) !== "user") continue;
    // offsetTop/offsetHeight avoid forced layout (getBoundingClientRect), but
    // offsetTop is measured from an offset parent the block's scroll never
    // moves - so against the block, the row's own rect is the only measure.
    if (!block) {
      if (el.offsetTop + el.offsetHeight <= scrollY + edge) candidate = i;
      continue;
    }
    // The row's own bottom: from its rect when that carries one, else its top
    // plus the offset height.
    const rect = el.getBoundingClientRect();
    const bottom =
      typeof rect.bottom === "number"
        ? rect.bottom
        : rect.top + (el.offsetHeight || 0);
    if (bottom <= blockTop) candidate = i;
  }
  const picked: Entry | undefined =
    candidate >= 0 ? entries[candidate] : undefined;
  const next: BarState = picked
    ? { index: candidate, teaser: teaserOf(picked) }
    : null;
  if (
    (next?.index ?? -1) === (last?.index ?? -1) &&
    (next?.teaser ?? "") === (last?.teaser ?? "")
  )
    return last;
  return next;
}

/** Merge appended transcript lines by stable transcript id, keeping file order. */
function mergeAppendedEntries(current: Entry[], appended: Entry[]): Entry[] {
  const merged = new Map<string | symbol, Entry>();
  const keyOf = (e: Entry): string | symbol =>
    e?.id === undefined || e?.id === null ? Symbol() : String(e.id);
  for (const e of current) merged.set(keyOf(e), e);
  for (const e of appended) merged.set(keyOf(e), e);
  return Array.from(merged.values());
}

export default function SessionView(props: BootProps) {
  const boot = useRef<BootProps>(props);
  const name = boot.current.name || "";
  const initial = boot.current.initial ?? null;

  const [entries, setEntries] = useState<Entry[]>(() =>
    initial?.success && Array.isArray(initial.data?.entries)
      ? initial.data.entries
      : []
  );
  const [meta, setMeta] = useState<{
    success: boolean;
    online: boolean;
    status: string | null;
    waitingFor?: string | null;
    /** Session file `updatedAt`. */
    updatedAt?: number | string | null;
    /** When status/waitingFor last changed: tells a stale reason from a fresh one. */
    statusUpdatedAt?: number | string | null;
  }>(() =>
    initial?.success
      ? {
          success: true,
          online: initial.data?.online !== false,
          status: (initial.data?.status as string | null) || "idle",
          waitingFor: (initial.data?.waitingFor as string | null) || null,
          updatedAt:
            (initial.data?.updatedAt as number | string | null) ?? null,
          statusUpdatedAt:
            (initial.data?.statusUpdatedAt as number | string | null) ?? null,
        }
      : {
          success: false,
          online: false,
          status: "idle",
          waitingFor: null,
          updatedAt: null,
          statusUpdatedAt: null,
        }
  );
  const [hero, setHero] = useState<string | null>(
    () => initial?.data?.hero ?? null
  );
  const [chatStatus, setChatStatus] = useState("");
  // The running indicator is the one place chat feedback is shown, so a status
  // error is handed to it instead of rendered as a separate status line.
  const chatStatusParsed = parseStatus(chatStatus);
  // Identity the same-project switcher keys off (current chip, project line).
  const [identity, setIdentity] = useState<{
    sessionId: string | null;
    cwd: string | null;
  }>({
    sessionId: initial?.data?.sessionId ?? null,
    cwd: initial?.data?.cwd ?? null,
  });
  const [uploadedImage, setUploadedImage] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<OptimisticEntry[]>([]);
  const optimisticTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  // Clear any pending optimistic fallback timers on unmount to avoid state
  // updates after the component is gone.
  useEffect(() => {
    return () => {
      for (const t of optimisticTimers.current.values()) clearTimeout(t);
      optimisticTimers.current.clear();
    };
  }, []);
  const [sending, setSending] = useState(false);
  // Horizontal gutter the fixed bottom bar mirrors from the message window,
  // so the input lines up with the transcript at every breakpoint. null until
  // measured: the bar then falls back to its own p-2 padding.
  const [gutter, setGutter] = useState<string | null>(null);
  const [sendCount, setSendCount] = useState(0); // tells ChatInput to reset auto-grow height after a clear
  const [interrupting, setInterrupting] = useState(false);
  // The running turn was stopped in band (Interrupt), the process is not frozen:
  // input stays usable and the next message starts a new turn.
  const [turnStopped, setTurnStopped] = useState(false);
  // The stop ladder had to leave the process SIGSTOP'd. Nothing resumes it -
  // sending the next message thaws it on delivery - so this is a caution to
  // show, never a control to offer. Seeded from the server's `stopped` so the
  // caution survives a page reload.
  const [frozen, setFrozen] = useState(
    () => !!initial?.success && initial.data?.stopped === true
  );
  // The "now" abort was sent but the session was not seen to go idle. Tracked
  // separately because an unconfirmed stop must not be shown as a stopped turn.
  const [stopUnconfirmed, setStopUnconfirmed] = useState(false);
  // How many typed-ahead messages the interrupt threw away. The user queued
  // them while the session was busy, so a silent drop is not an option.
  const [discarded, setDiscarded] = useState(0);
  // Why the interrupt could not stop the turn (no terminal, socket serves no
  // interrupt frame): shown in the running row instead of pretending it worked.
  const [interruptError, setInterruptError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  // A submitted message writes to the transcript via appendPrompt, which makes
  // SSE push an unchanged snapshot. Track the send so that push cannot clear
  // the optimistic "reconnecting" state before the POST itself finishes.
  const pendingSendRef = useRef(false);

  const contentRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLTextAreaElement>(null);
  const autoscrollRef = useRef<HTMLInputElement>(null);
  const [bar, setBar] = useState<BarState>(null);
  const [barOpen, setBarOpen] = useState<number | null>(null);
  const barRef = useRef<BarState>(null);
  barRef.current = bar;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  // Windowed rendering: mount the newest RENDER_WINDOW entries; older ones
  // mount in RENDER_BATCH steps (top sentinel or the "Show earlier" button).
  // `pin` is the key of the oldest mounted row, so appends grow the window
  // and nothing the user is reading unmounts (see transcript-window.ts).
  const [pin, setPin] = useState<string | null>(null);
  const start = windowStart(entries, pin);
  const shown = useMemo(
    () => (start > 0 ? entries.slice(start) : entries),
    [entries, start]
  );
  // The context bar pairs mounted .entry nodes with entries by index, so it
  // reads the mounted slice, never the full list.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const first = entries[start];
    if (!first) return;
    const key = entryKey(first, start);
    if (key !== pin) setPin(key);
  }, [entries, start, pin]);

  // Prepending older rows must not move what the user is looking at: note the
  // first mounted row's viewport offset, then restore it after the commit.
  // Browser scroll anchoring is off for that frame so the two never stack.
  const anchorRef = useRef<{ key: string; top: number } | null>(null);
  const loadEarlier = () => {
    if (start <= 0) return;
    const next = Math.max(0, start - RENDER_BATCH);
    const firstKey = entryKey(entries[start], start);
    const el = contentRef.current?.querySelector<HTMLElement>(
      `[data-entry-key="${firstKey}"]`
    );
    anchorRef.current = el
      ? { key: firstKey, top: el.getBoundingClientRect().top }
      : null;
    // Disabled only with an anchor: the layout effect re-enables it on the
    // anchor path alone, so anchorless it would stay off for the page's life.
    const scroller = document.scrollingElement as HTMLElement | null;
    if (scroller && el) scroller.style.overflowAnchor = "none";
    // bar.index points into `shown`, which this prepend shifts.
    setBarOpen(null);
    setPin(entryKey(entries[next], next));
  };
  const loadEarlierRef = useRef(loadEarlier);
  loadEarlierRef.current = loadEarlier;
  // "Go to top" (↑ Top, Home, Cmd/Ctrl+↑) means the transcript's first entry:
  // mount the whole history via the pin, then scroll to 0 after that commit.
  // A bare scrollTo(0) would trip the top sentinel, mount one batch, and the
  // prepend anchoring would hold the view off the top (one batch per press).
  const topRequestRef = useRef(false);
  const goTop = () => {
    if (start > 0 && entries[0]) {
      topRequestRef.current = true;
      anchorRef.current = null;
      setBarOpen(null);
      setPin(entryKey(entries[0], 0));
    } else {
      window.scrollTo({ top: 0 });
    }
  };
  const goTopRef = useRef(goTop);
  goTopRef.current = goTop;
  useEffect(() => {
    const editable = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return (
        !!el &&
        (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))
      );
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || editable(e.target)) return;
      const home = e.key === "Home" && !e.altKey && !e.shiftKey;
      const cmdUp =
        e.key === "ArrowUp" &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey;
      if (!home && !cmdUp) return;
      e.preventDefault();
      goTopRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useIsoLayoutEffect(() => {
    if (topRequestRef.current) {
      // The full history is mounted now: land on its first entry. No anchoring.
      topRequestRef.current = false;
      anchorRef.current = null;
      window.scrollTo({ top: 0 });
      return;
    }
    const a = anchorRef.current;
    if (!a) return;
    anchorRef.current = null;
    const el = contentRef.current?.querySelector<HTMLElement>(
      `[data-entry-key="${a.key}"]`
    );
    if (el) {
      const delta = el.getBoundingClientRect().top - a.top;
      if (delta) window.scrollBy(0, delta);
    }
    const scroller = document.scrollingElement as HTMLElement | null;
    if (scroller) scheduleFrame(() => (scroller.style.overflowAnchor = ""));
  }, [start]);

  // Scrolling near the top mounts the next batch. Only after real user input:
  // on first paint the sentinel is briefly on screen before the autoscroll to
  // the bottom, which must not cascade into loading the whole transcript.
  const sentinelRef = useRef<HTMLDivElement>(null);
  const userScrolledRef = useRef(false);
  useEffect(() => {
    const mark = () => (userScrolledRef.current = true);
    const opts = { passive: true } as const;
    for (const t of ["wheel", "touchmove", "keydown", "pointerdown"])
      window.addEventListener(t, mark, opts);
    return () => {
      for (const t of ["wheel", "touchmove", "keydown", "pointerdown"])
        window.removeEventListener(t, mark);
    };
  }, []);
  const hasEarlier = start > 0;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (records) => {
        if (userScrolledRef.current && records.some((r) => r.isIntersecting))
          loadEarlierRef.current();
      },
      { rootMargin: "600px 0px 0px 0px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasEarlier, start]);
  // The expand panel tracks the chip: it closes when the pinned message
  // changes (chip target moved to another entry) or the chip disappears.
  useEffect(() => {
    if (barOpen !== null && (!bar || bar.index !== barOpen)) setBarOpen(null);
  }, [bar, barOpen]);
  // Seeded from the module-level preference (see autoScrollOn above) so a
  // remount keeps the checkbox as the user left it.
  const [autoScroll, setAutoScroll] = useState(() => autoScrollOn);
  // While "Auto-scroll to bottom" is unchecked the page freezes: no state
  // updates, no status churn — DOM stays put while the user reads history.
  const liveRef = useRef(autoScrollOn);
  // Preserved through the compaction of the long context: every switcher strip
  // on the page is fed by this one listing from the page's stream, never by a
  // second fetch.
  // Same-project peers multiplexed on this page's session stream (switcher).
  // An in-app switch within the project starts from the chips the previous
  // page had (client-only cache); a fresh load starts from the SSR list, so
  // the chips are already painted when the stream's first push arrives.
  // recallPeers is client-only, so the fallback is what SSR rendered.
  const ssrPeers = (initial?.data?.peers as PeerSummary[] | undefined) ?? null;
  const [peers, setPeers] = useState<PeerSummary[] | null>(
    () =>
      recallPeers({
        sessionId: (initial?.data?.sessionId as string | undefined) ?? null,
        name,
      }) ?? ssrPeers
  );
  // The stream answered (message, 204 or HTTP error): a list still missing
  // then means "no peers" (older server), so the placeholder stands down.
  const [peersSettled, setPeersSettled] = useState(false);
  // A full snapshot (or a 204) answered: an empty list then means "no
  // messages yet", not "still loading".
  const [snapshotSeen, setSnapshotSeen] = useState(false);

  const sameMeta = (a: typeof meta, b: typeof meta) =>
    a.success === b.success &&
    a.online === b.online &&
    a.status === b.status &&
    a.waitingFor === b.waitingFor &&
    a.updatedAt === b.updatedAt &&
    a.statusUpdatedAt === b.statusUpdatedAt;

  const applyMeta = (d: any) => {
    // Identity (session id + project cwd) may arrive with any meta refresh.
    if (d.data?.sessionId || d.data?.cwd) {
      setIdentity((prev) => ({
        sessionId: d.data?.sessionId
          ? String(d.data.sessionId)
          : prev.sessionId,
        cwd: d.data?.cwd ? String(d.data.cwd) : prev.cwd,
      }));
    }
    // Only the session API carries `stopped`; SSE pushes omit it, so leave the
    // frozen flag alone when the field is absent.
    if (typeof d.data?.stopped === "boolean") setFrozen(d.data.stopped);
    // Status-only refreshes omit `hero`; keep the last known value then.
    if (d.data?.hero !== undefined)
      setHero(normalizeText(String(d.data.hero ?? "")) || null);
    const next: typeof meta = d.success
      ? {
          success: true,
          online: d.data?.online !== false,
          status: (d.data?.status as string | null) || "idle",
          waitingFor: (d.data?.waitingFor as string | null) || null,
          updatedAt: (d.data?.updatedAt as number | string | null) ?? null,
          statusUpdatedAt:
            (d.data?.statusUpdatedAt as number | string | null) ?? null,
        }
      : {
          success: false,
          online: false,
          status: "idle",
          waitingFor: null,
          updatedAt: null,
          statusUpdatedAt: null,
        };
    // Repeated identical SSE pushes must not churn meta or reconnecting state.
    setMeta((prev) => (sameMeta(prev, next) ? prev : next));
    // A successful meta refresh proves connectivity even if SSE never recovers.
    if (!pendingSendRef.current)
      setReconnecting((prev) => (prev ? false : prev));
  };

  const reconcileOptimistic = (next: Entry[]) => {
    setOptimistic((prev) =>
      prev.filter((o) => {
        // Only treat a server entry as the authoritative counterpart if it
        // appears at/after the position the transcript had when we sent (sentAt
        // ordering guard): otherwise a pre-existing identical user message would
        // incorrectly evict an optimistic item that has not yet been persisted.
        const matched = next.some((e: Entry, idx: number) => {
          if (e?.role !== "user") return false;
          if (
            normalizeText(String(e.text ?? e.html ?? "")) !==
            normalizeText(String(o.text ?? ""))
          )
            return false;
          // Ids are physical transcript lines, so they stay valid when the SSR
          // tail is replaced by the full transcript; indexes do not.
          if (typeof o.baseId === "number" && typeof e.id === "number")
            return e.id > o.baseId;
          return idx >= (o.baseCount ?? 0);
        });
        if (matched) {
          const t = optimisticTimers.current.get(o.localId);
          if (t) {
            clearTimeout(t);
            optimisticTimers.current.delete(o.localId);
          }
        }
        return !matched;
      })
    );
  };

  const applyEntries = (d: any) => {
    if (d.success && Array.isArray(d.data?.entries)) {
      const next = d.data.entries as Entry[];
      setEntries(next);
      reconcileOptimistic(next);
    }
  };

  /** Full catch-up: reload entries + state (initial paint, and on re-enabling). */
  const catchUp = async () => {
    if (!liveRef.current) return;
    try {
      const r = await fetch("/my/api/session?name=" + encodeURIComponent(name));
      const d = await r.json();
      if (!liveRef.current) return;
      applyEntries(d);
      applyMeta(d);
    } catch {}
  };

  useEffect(() => {
    if (!name) return;
    const close = connectSseStream(
      "/my/api/session/events?peers=1&name=" + encodeURIComponent(name),
      {
        onMessage: (payload) => {
          setPeersSettled(true);
          if (!liveRef.current) return;
          const d = payload as {
            error?: string;
            append?: boolean;
            appended?: Entry[];
            data?: { entries?: Entry[]; [key: string]: unknown };
          };
          if (d.error) {
            setChatStatus(errorStatus(d.error));
            setReconnecting(false);
          } else {
            if (d.append === true) {
              const appended = Array.isArray(d.appended) ? d.appended : [];
              if (appended.length) {
                const next = mergeAppendedEntries(entriesRef.current, appended);
                // React batches renders: keep the cursor in sync now so a second
                // SSE message in the same tick merges onto this snapshot.
                entriesRef.current = next;
                setEntries(next);
                reconcileOptimistic(next);
              }
            } else if (Array.isArray(d.data?.entries)) {
              const next = d.data.entries;
              setSnapshotSeen(true);
              entriesRef.current = next;
              setEntries(next);
              reconcileOptimistic(next);
            }
            const peerList = (d.data as { peers?: unknown } | undefined)?.peers;
            // Peers are re-sent on every poll: keep the old array when equal so
            // an unchanged list does not re-render the whole view each push.
            if (Array.isArray(peerList)) {
              const nextPeers = peerList as PeerSummary[];
              rememberPeers(nextPeers);
              setPeers((prev) =>
                JSON.stringify(prev) === JSON.stringify(nextPeers)
                  ? prev
                  : nextPeers
              );
            }
            applyMeta(d);
            if (!pendingSendRef.current) setReconnecting(false);
          }
        },
        onNoContent: () => {
          setPeersSettled(true);
          setSnapshotSeen(true);
          if (liveRef.current) setReconnecting(false);
        },
        onHttpError: () => {
          setPeersSettled(true);
          if (liveRef.current) setReconnecting(false);
        },
        onDisconnect: () => {
          if (liveRef.current) setReconnecting(true);
        },
      }
    );
    return close;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  // Context bar follows scrolling (throttled via rAF to avoid layout thrash
  // on mobile Safari; updateBar is also internally guarded).
  useEffect(() => {
    let raf = 0;
    let pending = false;
    const run = () => {
      pending = false;
      raf = 0;
      if (!liveRef.current) return;
      setBar((b) => updateBar(contentRef.current, shownRef.current, b));
    };
    const onScroll = () => {
      if (pending) return;
      pending = true;
      raf = scheduleFrame(run);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    if (liveRef.current) setBar((b) => updateBar(contentRef.current, shown, b));
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  // Keep page content from being hidden behind the fixed bottom bar: measure
  // the bar's rendered height and apply it as bottom padding to the content.
  useEffect(() => {
    const bar = bottomBarRef.current;
    const content = contentRef.current;
    if (!bar || !content) return;
    let raf = 0;
    let lastPb = "";
    let lastGutter = "";
    const apply = () => {
      if (raf) return;
      raf = scheduleFrame(() => {
        raf = 0;
        const next = `${bar.offsetHeight + BOTTOM_BAR_GAP}px`;
        if (next !== lastPb) {
          lastPb = next;
          content.style.paddingBottom = next;
        }
        // Mirror the transcript's real left inset so the bar's controls share
        // its box: the message window's offset from #root's content edge
        // (which already carries #root's own padding) plus its own padding.
        // jsdom has no layout, so a DOM without getComputedStyle keeps the
        // fallback padding instead.
        const view = content.ownerDocument.defaultView;
        if (view?.getComputedStyle) {
          const root = content.parentElement;
          const rootStyle = root && view.getComputedStyle(root);
          const contentStyle = view.getComputedStyle(content);
          const rootBorder = root
            ? parseFloat(rootStyle?.borderLeftWidth || "0") || 0
            : 0;
          const offset =
            root
              ? content.getBoundingClientRect().left -
                root.getBoundingClientRect().left -
                rootBorder +
                (parseFloat(contentStyle.paddingLeft) || 0)
              : parseFloat(contentStyle.paddingLeft) || 0;
          const g = `${offset}px`;
          if (g !== lastGutter) {
            lastGutter = g;
            setGutter(g);
          }
        }
      });
    };
    apply();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(apply);
      ro.observe(bar);
      (content as any)._ro = ro;
    }
    window.addEventListener("resize", apply);
    return () => {
      if (raf) cancelFrame(raf);
      if ((content as any)._ro) (content as any)._ro.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, []);

  // Post-paint pass: refresh the context-bar target (guarded set in updateBar).
  // Only re-run when entries change, not every render.
  useEffect(() => {
    if (!liveRef.current) return;
    setBar((b) => updateBar(contentRef.current, shown, b));
  }, [shown]);

  // One set of follow rules (see followScroll above, the pure decision
  // function): the transcript block is the scroller, so the decisions are
  // applied to its scrollTop.
  const pinnedRef = useRef(true);
  const blockScrollerOf = (content: HTMLElement | null): HTMLElement | null => {
    if (!content) return null;
    const win = content.closest<HTMLElement>("#message-window");
    if (!win || win === content) return null;
    // Only a real scroll container counts: with the nested scroller gone the
    // page scrolls, and following the block's (never-moving) scrollTop would
    // silently do nothing.
    if (typeof getComputedStyle === "function") {
      const overflow = getComputedStyle(win).overflowY;
      if (overflow !== "auto" && overflow !== "scroll") return null;
    }
    return win;
  };
  // Where the block's content ends (its scrollHeight is kept current by the
  // browser after the commit). Landing the bottom is also a re-pin: asking for
  // the bottom is the user's decision that the next entries should follow.
  const landBottom = () => {
    const scroller = blockScrollerOf(contentRef.current);
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    else scrollToBottom(contentRef.current, bottomBarRef.current, true);
    pinnedRef.current = true;
  };
  // Post-commit: follow new entries while pinned, else leave the reader alone.
  useIsoLayoutEffect(() => {
    if (pinnedRef.current && autoscrollRef.current?.checked !== false) landBottom();
  }, [entries]);
  useEffect(() => {
    // The scroller that actually moves: the block when it is a scroll
    // container, else the page (a bare render with no block).
    const block = blockScrollerOf(contentRef.current);
    const scroller: HTMLElement = block ?? (document.scrollingElement as HTMLElement) ?? document.documentElement;
    const metrics = (): { scrollTop: number; scrollHeight: number; clientHeight: number } =>
      block
        ? { scrollTop: block.scrollTop, scrollHeight: block.scrollHeight, clientHeight: block.clientHeight }
        : { scrollTop: window.scrollY, scrollHeight: document.documentElement.scrollHeight, clientHeight: window.innerHeight };
    const onScroll = () => {
      // Only the user's own scrolling changes the pin: a page of earlier
      // entries inserted above moves scrollTop too, and must not read as
      // "scrolled up" (nothing would follow the stream again).
      if (userScrolledRef.current) {
        userScrolledRef.current = false;
        pinnedRef.current = followScroll(metrics());
      }
    };
    // Real input marks the scroll it causes, so onScroll can tell it from
    // programmatic changes (content growing above, a landing).
    const markUser = () => {
      userScrolledRef.current = true;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", markUser, { passive: true });
    scroller.addEventListener("touchstart", markUser, { passive: true });
    scroller.addEventListener("keydown", markUser);
    scroller.addEventListener("pointerdown", markUser);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", markUser);
      scroller.removeEventListener("touchstart", markUser);
      scroller.removeEventListener("keydown", markUser);
      scroller.removeEventListener("pointerdown", markUser);
    };
  }, [shown]);

  // Scroll maintenance on transcript growth (entries only — bar changes must
  // never yank the scroll position while the user reads history):
  //  - auto-scroll to bottom (when enabled)
  //  - otherwise freeze the view on the same transcript line, re-anchoring for
  //    any pinned context-bar space that appeared above
  //  - without the bar, plain growth below keeps scrollTop untouched
  useEffect(() => {
    const root = contentRef.current;
    const sc = autoscrollRef.current;
    if (!root) return;
    if (sc?.checked) {
      scrollToBottom(root, bottomBarRef.current);
      return;
    }
  }, [entries]);

  // A session switch lands the new page at the transcript's bottom: the shell
  // is told not to scrollTo(0) for a switcher navigation, and this layout effect
  // lands the bottom after the DOM is committed but before the paint, so the
  // top never flashes. Keyed on the route so a same-route switch (no remount)
  // still runs. With "Auto-scroll to bottom" unchecked the user is reading
  // history, so their position is kept instead of forcing the bottom.
  const route = initial?.data?.name ?? name;
  useIsoLayoutEffect(() => {
    const sc = autoscrollRef.current;
    if (sc?.checked) scrollToBottom(contentRef.current, bottomBarRef.current);
  }, [route]);

  // The header always names the status: RunningIndicator only mounts for
  // busy/waiting, so an idle session would otherwise show no status at all.
  const status = meta.status || "idle";
  // null until the client knows the clock, so SSR and hydration agree.
  const now = useNow();
  const waiting =
    status === "waiting"
      ? classifyWaiting({
          status,
          waitingFor: meta.waitingFor,
          statusUpdatedAt: meta.statusUpdatedAt,
          updatedAt: meta.updatedAt,
          now,
        })
      : null;
  const waitingReason = waiting ? ` — ${waitingSummary(waiting)}` : "";
  const stateText = reconnecting
    ? "🔄 reconnecting…"
    : !meta.success
      ? "⚠️ unavailable"
      : `${statusEmoji(status)} ${status}${waitingReason} · ${onlineEmoji(meta.online)} ${meta.online ? "online" : "offline"}`;
  const chatOpen = meta.success && meta.online;
  // A stop worth retrying: the turn was stopped but the outcome is in doubt
  // (the "now" abort timed out, or the last press errored). A confirmed stop has
  // nothing left to retry - the next action is a message, not another press.
  const stopRetryable = turnStopped && (stopUnconfirmed || !!interruptError);

  // A session that is running again has superseded the stop: a frozen process
  // that reached busy was thawed by a delivery, and the stop markers describe a
  // turn that is over.
  useEffect(() => {
    if (meta.status === "busy" || meta.status === "waiting") {
      setFrozen(false);
      setTurnStopped(false);
      setStopUnconfirmed(false);
      setDiscarded(0);
    }
  }, [meta.status]);

  const sendMessage = async (rawText: string) => {
    const text = String(rawText || "").trim();
    if (!text || sending) return;
    const localId =
      "optimistic-" +
      (typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : String(Date.now()) + Math.random());
    const baseCount = entriesRef.current.length;
    const lastId = entriesRef.current[baseCount - 1]?.id;
    const baseId = typeof lastId === "number" ? lastId : undefined;
    setOptimistic((prev) => [
      ...prev,
      { localId, text, baseCount, baseId, status: "sending" },
    ]);
    // Optimistically flag reconnecting until the send finishes. Keep the mobile
    // perf guard: don't flip state while the view is frozen.
    if (liveRef.current) {
      pendingSendRef.current = true;
      setReconnecting(true);
    }
    const input = chatRef.current;
    if (input) input.value = "";
    setSendCount((n) => n + 1);
    try {
      scrollToBottom(contentRef.current, bottomBarRef.current);
    } catch {}
    setSending(true);
    // The stop markers have done their job once a new message is on its way -
    // this message is the new turn the interrupt was clearing the way for.
    setTurnStopped(false);
    setStopUnconfirmed(false);
    setDiscarded(0);
    setInterruptError(null);
    try {
      // Submitting to a frozen session is exactly how it is thawed: delivery
      // SIGCONTs a stopped process, and the status stream clears the frozen
      // flag once the session reads as busy again.
      setChatStatus("sending...");
      const r = await fetch("/my/api/talk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          message: text,
          image: uploadedImage || undefined,
        }),
      });
      const d = await r.json();
      const inner = d?.data;
      if (d.success && inner?.success !== false) {
        setChatStatus("sent");
        setUploadedImage(null);
        setOptimistic((prev) =>
          prev.map((o) =>
            o.localId === localId ? { ...o, status: "sent" } : o
          )
        );
        // Fallback: clear a sent optimistic item after 30s if server batch never matches.
        const timer = setTimeout(() => {
          setOptimistic((prev) =>
            prev.filter((o) => !(o.localId === localId && o.status === "sent"))
          );
          optimisticTimers.current.delete(localId);
        }, 30000);
        optimisticTimers.current.set(localId, timer);
      } else {
        setChatStatus(errorStatus(inner?.message || d.error || "failed"));
        setOptimistic((prev) =>
          prev.map((o) =>
            o.localId === localId ? { ...o, status: "failed" } : o
          )
        );
      }
    } catch (e) {
      setChatStatus(errorStatus(String(e)));
      setOptimistic((prev) =>
        prev.map((o) =>
          o.localId === localId ? { ...o, status: "failed" } : o
        )
      );
    } finally {
      pendingSendRef.current = false;
      setReconnecting(false);
      setSending(false);
    }
  };

  const send = async () => {
    const input = chatRef.current;
    if (!input) return;
    await sendMessage(input.value);
  };

  const retryOptimistic = async (localId: string) => {
    const item = optimistic.find((o) => o.localId === localId);
    if (!item) return;
    const t = optimisticTimers.current.get(localId);
    if (t) {
      clearTimeout(t);
      optimisticTimers.current.delete(localId);
    }
    setOptimistic((prev) => prev.filter((o) => o.localId !== localId));
    await sendMessage(item.text);
  };

  const interrupt = async () => {
    // Pressing again is allowed on purpose: a stop that did not take (still
    // busy, unconfirmed, or an error) can be retried. A lone Escape on an idle
    // session could exit the TUI, but that is guarded server-side: stopTurn
    // re-reads the live status and sends nothing when the session is already
    // idle ("nothing to stop"). Only one request is in flight at a time.
    if (interrupting) return;
    setInterrupting(true);
    setInterruptError(null);
    setChatStatus("interrupting...");
    try {
      // Stop the turn, not the process: the session keeps reading input and
      // the next submitted message starts a new turn.
      const r = await fetch("/my/api/session/interrupt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const d = await r.json();
      if (d?.success) {
        // Last resort: the ladder left the process SIGSTOP'd. Reported, not
        // acted on - the next message the user sends is what thaws it.
        setFrozen(d?.frozen === true || d?.via === "sigstop");
        setTurnStopped(d?.idle !== true);
        // Only the "now" path reports confirmation; null means "not in doubt".
        setStopUnconfirmed(d?.confirmed === false);
        setDiscarded(Number(d?.discarded) || 0);
        setChatStatus(
          d?.idle
            ? "nothing to stop"
            : d?.confirmed === false
              ? "stop sent, unconfirmed"
              : "turn stopped"
        );
        try {
          const metaRes = await fetch(
            "/my/api/session?statusOnly=1&name=" + encodeURIComponent(name)
          );
          const metaJson = await metaRes.json();
          if (metaJson?.success) {
            setMeta({
              success: true,
              online: metaJson.data?.online !== false,
              status: (metaJson.data?.status as string | null) || "idle",
              waitingFor: (metaJson.data?.waitingFor as string | null) || null,
              updatedAt:
                (metaJson.data?.updatedAt as number | string | null) ?? null,
              statusUpdatedAt:
                (metaJson.data?.statusUpdatedAt as number | string | null) ??
                null,
            });
            // The session API reports a SIGSTOP'd process as stopped; a turn
            // stopped in band never sets it.
            if (metaJson.data?.stopped === true) setFrozen(true);
            if (metaJson.data?.hero !== undefined)
              setHero(normalizeText(String(metaJson.data.hero ?? "")) || null);
          }
        } catch {}
      } else {
        // Honest failure: nothing was stopped, so say so where the user is
        // looking (the running row) as well as in the status line.
        setInterruptError(String(d?.error || "could not stop the turn"));
        setChatStatus(errorStatus(d?.error || "failed"));
      }
    } catch (e) {
      setInterruptError(String(e));
      setChatStatus(errorStatus(String(e)));
    } finally {
      setInterrupting(false);
    }
  };

  // bar.index points into the mounted slice (updateBar reads `shown`).
  const barEntry: Entry | undefined =
    bar && barOpen === bar.index ? shown[bar.index] : undefined;

  // Same-project session switcher (strip + sheet/dialog + header nav). The
  // current session's chip takes its status from `meta` (same SSE snapshot as
  // the badge), not from the peers list the server caches for
  // SESSION_PEERS_TTL_MS; unchanged overlay output keeps the peers identity.
  const project = usePeerSessions(
    useMemo(
      () =>
        hydrateCurrentPeer(peers, {
          sessionId: identity.sessionId,
          name,
          status: meta.status,
          waitingFor: meta.waitingFor,
          online: meta.online,
        }),
      [
        peers,
        identity.sessionId,
        name,
        meta.status,
        meta.waitingFor,
        meta.online,
      ]
    ),
    identity.cwd
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  // Element that opened the switcher (click target); focus returns here on
  // close even when the browser never focused it (Safari pointer clicks).
  const switcherOpenerRef = useRef<HTMLElement | null>(null);
  const openSwitcher = (opener?: HTMLElement | null) => {
    switcherOpenerRef.current = opener ?? null;
    setSwitcherOpen(true);
  };
  const cur = { sessionId: identity.sessionId, name };
  // Alt+K / Alt+←/→ stay as headless shortcuts; the visible way to switch
  // is the bottom chip strip and its "N ▴" button.
  useSwitcherShortcuts({
    list: project.list,
    cur,
    expanded: switcherOpen,
    onOpen: openSwitcher,
  });
  const currentLive = project.list.find((s) => isCurrent(s, cur));
  const title =
    (initial?.data?.name as string | undefined) || name || "Session";

  // The layout renderer is the only interface (the legacy tree is gone).
  // LayoutScreen is only the shell here: the transcript, the running row and
  // the controls are this component's (they are interactive and stream their
  // own data), so this tree is drawn inside the layout's slots.
  // The transcript content only: the header region, the scrollable message
  // window, and the running row. The bottom bar and the switcher are the
  // page's controls, so they stay outside the slot the layout owns; the
  // layout provides that slot (session-transcript) here.
  // The chat window's tail: the running indicator with Interrupt after it, the
  // stopped/frozen/error notes. It used to sit inside the transcript - the spot
  // #chat-running had in the old tree - which buried the interrupt control
  // thousands of pixels up the scroll. It is now a value the layout places:
  // it goes in the bottom region (statusbar slot), so it is
  // reachable without scrolling and still renders exactly once.
  // The scroll controls (auto-scroll, top, bottom, the state line): page
  // behaviour (refs, catch-up, live status), so the page owns them. Legacy
  // draws them in the fixed bar; layout mode hands them to the statusbar slot.
  const scrollControls = (
      <div
        className="flex items-center gap-1"
        role="toolbar"
        aria-label="Session scroll controls"
      >
        <label className="text-text-muted focus-within:ring-accent-collaboration/25 flex h-8 min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs focus-within:ring-2">
          <input
            id="autoscroll"
            ref={autoscrollRef}
            type="checkbox"
            checked={autoScroll}
            onChange={() => {
              const sc = autoscrollRef.current;
              const on = !sc || sc.checked;
              autoScrollOn = on;
              setAutoScroll(on);
              liveRef.current = on;
              if (on) {
                // Re-enabling means "follow the stream again": catch up
                // and land the bottom (both trees), not just refresh in
                // place.
                catchUp();
                scrollToBottom(contentRef.current, bottomBarRef.current);
                landBottom();
              }
            }}
          />
          Auto-scroll
        </label>
        <button
          type="button"
          id="scroll-top"
          aria-label="Scroll to top"
          className="text-text-muted border-border hover:bg-border/30 focus-visible:ring-accent-collaboration inline-flex h-8 min-h-8 w-8 cursor-pointer items-center justify-center rounded-md border px-0 text-xs focus-visible:ring-2 focus-visible:outline-none"
          onClick={goTop}
        >
          ↑
        </button>
        <button
          type="button"
          id="scroll-bottom"
          aria-label="Scroll to bottom"
          className="text-text-muted border-border hover:bg-border/30 focus-visible:ring-accent-collaboration inline-flex h-8 min-h-8 w-8 cursor-pointer items-center justify-center rounded-md border px-0 text-xs focus-visible:ring-2 focus-visible:outline-none"
          onClick={() => {
            // The block's own scroller (the page never moves).
            scrollToBottom(contentRef.current, bottomBarRef.current);
            landBottom();
          }}
        >
          ↓
        </button>
        <span
          id="session-state"
          role="status"
          aria-live="polite"
          // The header has one line; hover keeps Claude Code's own words.
          title={waiting ? waitingFull(waiting) : undefined}
          data-waiting-kind={waiting ? waiting.kind : undefined}
          className="text-text-muted ml-auto text-xs whitespace-nowrap"
        >
          {stateText}
        </span>
      </div>
  );

  const runningRowContent = (
    <>
{(meta.status === "busy" ||
    meta.status === "waiting" ||
    frozen ||
    interrupting ||
    turnStopped ||
    interruptError ||
    chatStatusParsed.isError) && (
    <div
      className="mb-2 flex min-w-0 flex-wrap items-center gap-2"
      data-running-row=""
    >
      <RunningIndicator
        key="chat-running"
        // A stopped turn is not a running one. Rule: after a confirmed stop
        // the row says "turn stopped" with no dots, no "Running" and no
        // ticking time, even if the last status snapshot still says busy -
        // the stop is the freshest fact and the header (#session-state)
        // keeps showing the server's status, so a lag is not hidden. A
        // waiting status is kept: it carries an actionable reason (a
        // permission prompt) and never claims "Running". A frozen process
        // keeps the busy presentation: its turn really is mid-flight.
        phase={
          turnStopped && !frozen && meta.status !== "waiting"
            ? "stopped"
            : meta.status === "waiting"
              ? "waiting"
              : "busy"
        }
        reason={meta.waitingFor}
        updatedAt={meta.statusUpdatedAt ?? meta.updatedAt}
        error={chatStatusParsed.isError ? chatStatusParsed.message : null}
        className="entry min-w-0 flex-1 text-xs"
      />
      {/* Waiting is included on purpose: a session parked on a permission
          prompt has a live turn, and the row that explains the wait used to
          carry no control at all while the button's own "Interrupt anyway"
          branches below were written for exactly this state. */}
      {(meta.status === "busy" ||
        meta.status === "waiting" ||
        interrupting) && (
        <button
          id="chat-interrupt"
          type="button"
          className="border-border bg-surface text-text-primary hover:bg-border/30 focus-visible:ring-accent-collaboration focus-visible:ring-offset-surface min-h-10 shrink-0 cursor-pointer rounded-lg border px-3 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:opacity-50"
          onClick={interrupt}
          // Stays enabled after a stop so a stop that did not take can be
          // retried. What keeps a repeat press from sending a lone Escape to
          // an idle session (which can exit the TUI) is server-side: stopTurn
          // re-reads the live status first and sends nothing when idle.
          disabled={sending || interrupting}
          aria-label={
            stopRetryable
              ? "Interrupt again - press if the turn did not stop; otherwise send a message to start a new turn"
              : turnStopped
                ? "The turn was stopped - send a message to start a new turn"
                : meta.status === "waiting"
                  ? "Interrupt anyway - the session is waiting for you and interrupting is not the way to answer it"
                  : "Interrupt: stop the running turn (the session keeps running)"
          }
          title={meta.status === "waiting" ? "Interrupt anyway" : undefined}
        >
          {meta.status === "waiting" && !turnStopped
            ? "⏹️ Interrupt anyway"
            : "⏹️ Interrupt"}
        </button>
      )}
      {/* A stopped turn is not a dead session: say so, and say what the next
          action is, since the turn may still finish on its own. Never over a
          frozen process: its turn was not stopped but suspended mid-flight,
          so "send a message to start a new turn" would contradict
          #turn-frozen below, which says that same message brings the frozen
          turn back with it. */}
      {turnStopped &&
        !frozen &&
        (stopUnconfirmed ? (
          // The abort was sent over a message, not a signal, and the session
          // did not go idle in time. Saying "stopped" here would be a claim
          // the server never made - say what was actually done instead.
          <span id="turn-stopped" className="text-orange shrink-0 text-xs">
            ⏹ stop sent · not confirmed — the session may still be working ·
            check the transcript
          </span>
        ) : (
          // The interrupt left nothing behind, which is the whole point:
          // nothing held, nothing to resume, the queue thrown away. The
          // discarded count is named because those were the user's own
          // typed-ahead messages.
          <span
            id="turn-stopped"
            className="text-text-muted shrink-0 text-xs"
          >
            ⏹ turn stopped
            {discarded > 0
              ? ` · discarded ${discarded} queued message${discarded === 1 ? "" : "s"}`
              : ""}{" "}
            · send a message to start a new turn
          </span>
        ))}
      {/* The ladder's last resort. Nothing in the UI thaws a frozen process
          because nothing in this codebase resumes anything any more: the
          next message does it, since delivery SIGCONTs a stopped session.
          The frozen turn comes back with it, which is the part the user has
          to know before they send. */}
      {frozen && (
        <span id="turn-frozen" className="text-text-muted shrink-0 text-xs">
          ❄ process frozen
          {discarded > 0
            ? ` · discarded ${discarded} queued message${discarded === 1 ? "" : "s"}`
            : ""}{" "}
          · your next message wakes it, and the frozen turn continues
          alongside it
        </span>
      )}
      {/* The real outcome when the turn could not be stopped. */}
      {interruptError && (
        <span
          id="interrupt-error"
          role="status"
          className="text-orange min-w-0 basis-full text-xs"
        >
          ⚠ Could not stop the turn: {interruptError}
        </span>
      )}
    </div>
  )}
    </>
  );
  // Legacy: the row stays at the end of the transcript (its old spot, after the
  // entries and optimistic rows). Layout: the transcript block draws it below
  // its scroll area (tail), so the interrupt control is reachable without
  // scrolling - never both, so #chat-interrupt renders once.
  const runningRow = (
    <div className="min-h-0" data-running-tail="">
      {runningRowContent}
    </div>
  );
  const transcriptTail = runningRow;

  const body = (
    <div ref={contentRef} className="p-3">
      <div className="mb-1 flex items-center gap-2 sm:gap-3">
        <a
          href="/my/sessions"
          className="text-accent-collaboration shrink-0 text-xs hover:underline"
        >
          <span className="sm:hidden">← Sessions</span>
          <span className="hidden sm:inline">← Back to sessions</span>
        </a>
        <h1
          className="font-display min-w-0 flex-1 truncate text-xl font-semibold sm:text-2xl"
          title={title}
        >
          {/* Below sm the name is middle-truncated so its suffix (-0f, -83)
              stays visible on narrow screens; screen readers always get the
              full name. */}
          <span aria-hidden="true" className="sm:hidden" data-h1-short="">
            {middleTruncate(title, H1_MOBILE_MAX)}
          </span>
          <span className="sr-only sm:not-sr-only">{title}</span>
        </h1>
      </div>
      {entries.length === 0 && optimistic.length === 0 ? (
        <p className="text-text-muted">
          {snapshotSeen ? "No messages yet." : "Loading session transcript..."}
        </p>
      ) : (
        <>
          {hasEarlier && (
            // Sentinel for scroll-up loading, plus a keyboard/a11y fallback.
            <div
              ref={sentinelRef}
              data-earlier-sentinel=""
              className="mb-2 flex justify-center"
            >
              <button
                type="button"
                data-show-earlier=""
                onClick={loadEarlier}
                className="border-border bg-surface text-text-muted hover:bg-border/30 focus-visible:ring-accent-collaboration cursor-pointer rounded-sm border px-3 py-1 text-sm focus-visible:ring-2 focus-visible:outline-none"
              >
                Show earlier messages ({start})
              </button>
            </div>
          )}
          {shown.map((e, i) => {
            // Stable transcript id: when the full SSE snapshot replaces the
            // SSR tail, or older rows mount, each row keeps its DOM and fold state.
            const key = entryKey(e, start + i);
            return (
              <Entry
                key={key}
                dataKey={key}
                e={e}
                sessionName={name}
                entryId={e.id ?? start + i}
                hero={hero}
              />
            );
          })}
          {optimistic.map((o) => (
            <OptimisticEntryRow
              key={o.localId}
              entry={o}
              onRetry={retryOptimistic}
            />
          ))}
        </>
      )}
      {/* The composer's bar, fixed (the layout's composer block draws nothing
          when pinned): one element, one geometry (bottomBarRef, the measured
          gutter, safe-area padding). The strip and dialog inside it are the
          page's: the layout's switcher block draws this same slot. */}
      <div data-session-controls="">
      <div
        ref={bottomBarRef}
        className="bg-surface fixed right-0 bottom-0 left-0 z-20 py-2 lg:left-28"
        style={{
          paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))",
        }}
        role="region"
        aria-label="Session controls"
      >
        {/* Same box as the message window: #root's container column plus
            the measured inset of #message-window. The bar spans the viewport
            for its background, but its controls line up with the transcript
            column instead of the screen edges (the container's padding until
            measured). */}
        <div
          className="container flex flex-col gap-2"
          style={
            gutter
              ? { paddingLeft: gutter, paddingRight: gutter }
              : undefined
          }
        >
          {scrollControls}
          <ChatInput
            chatOpen={chatOpen}
            chatRef={chatRef}
            sending={sending}
            uploadedImage={uploadedImage}
            onImageChange={setUploadedImage}
            onSend={send}
            resetSignal={sendCount}
          />
        </div>
      </div>
      </div>
    </div>
  );

  return (
    <LayoutScreen
      screen="session"
      layout={props.layout}
      layoutError={props.layoutError}
      // The switcher block is part of the layout, but its data is live: it
      // gets the same peers this page streams, not the layout's snapshot.
      switcher={{
        // The whole ProjectSession row: the strip reads hero, launchedBy,
        // waitingFor and updatedAt from it, so trimming it here silently
        // drops the PO tag, the pty badge and the waiting reason.
        chips: project.list as unknown as Record<string, unknown>[],
        current: name,
        currentSessionId: identity.sessionId,
        projectSize: typeof initial?.data?.projectSize === "number" ? initial.data.projectSize : project.list.length,
        settled: peers !== null,
        now,
      }}
      // The interrupt control belongs to the bottom region, not the scrolling
      // transcript: the transcript block draws it below its scroll area, and
      // the scroll controls go to the statusbar slot.
      tail={transcriptTail}
      // Behaviour stays the page's, placement stays the layout's: the blocks
      // that would be inert fallbacks in a layout draw the page's own live
      // elements here (context bar with its toggle, switcher trigger with the
      // dialog, composer with the real send and textarea ref).
      slots={{
        "session-state": scrollControls,
        "context-bar": (
          <ContextBar
            bar={bar}
            open={barOpen === bar?.index}
            onToggle={() =>
              setBarOpen((i) =>
                bar && i === bar.index ? null : (bar?.index ?? null)
              )
            }
          >
            {barEntry && (
              <EntryBody
                e={barEntry}
                sessionName={name}
                entryId={barEntry?.id ?? bar?.index}
              />
            )}
          </ContextBar>
        ),
        // The strip and the dialog it opens: the layout's switcher block draws
        // this slot, so there is one strip, and the dialog is the page's
        // control, not a region.
        "session-switcher": (
          <>
            <SwitcherStrip
              list={project.list}
              projectSize={initial?.data?.projectSize}
              settled={peersSettled}
              cur={cur}
              state={project.state}
              now={now}
              expanded={switcherOpen}
              onOpen={openSwitcher}
            />
            <SessionSwitcher
              open={switcherOpen}
              onClose={() => setSwitcherOpen(false)}
              openerRef={switcherOpenerRef}
              list={project.list}
              cur={cur}
              state={project.state}
              now={now}
              cwd={identity.cwd}
            />
          </>
        ),
        composer: (
          <ChatInput
            chatOpen={chatOpen}
            chatRef={chatRef}
            sending={sending}
            uploadedImage={uploadedImage}
            onImageChange={setUploadedImage}
            onSend={send}
            resetSignal={sendCount}
          />
        ),
      }}
    >
      {body}
    </LayoutScreen>
  );
}

// Hydration is performed automatically by the build shim (see tools/build-client.ts).
