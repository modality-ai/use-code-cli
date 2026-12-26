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
import { isHumanSender, senderLabel, type Sender } from "../../../../lib/message-sender";
import type { SessionData } from "./session-data";
import { onlineEmoji, statusEmoji } from "./store";
import { errorStatus, parseStatus } from "../../../../lib/chat-status";
import ChatInput from "./ChatInput.client";
import { writeDraft } from "./chat-draft";
import RunningIndicator from "./RunningIndicator.client";
import OptimisticEntryRow, {
  isNotDelivered,
  type OptimisticEntry,
} from "./OptimisticEntry.client";
import { MessageBody, MessageImage, MessageRow } from "./MessageRow";
import ContextBar, { type BarState } from "./ContextBar.client";
import BlockThinking from "../../../../lib/web/blocks/BlockThinking";
import { ToolBlock } from "../../../../lib/web/blocks/registry";
import { connectSseStream } from "../../sse-stream";
import {
  type PeerSummary,
  type SwitcherState,
  hydrateCurrentPeer,
  isCurrent,
  recallPeers,
  rememberPeers,
  useNow,
  usePeerSessions,
} from "./project-sessions";
import { middleTruncate } from "../../../../lib/web/middle-truncate";
import {
  classifyWaiting,
  waitingFull,
  waitingSummary,
} from "../../../../lib/waiting-text";
import SwitcherStrip from "./SwitcherStrip.client";
import SessionSwitcher from "./SessionSwitcher.client";
import { ProjectLine, useSwitcherShortcuts } from "./SwitcherNav.client";
import { RENDER_BATCH, entryKey, windowStart } from "./transcript-window";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, takeRestore, useReturnPoint } from "../../../../lib/web/return-point";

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
 *
 * The landing is deferred, so its timer lives in the caller's `timer` ref: a
 * new landing replaces the pending one, and the view clears it on unmount and
 * on an explicit go-to-top, so a stale landing never yanks the user back down.
 */
type LandingTimer = { current: ReturnType<typeof setTimeout> | null };
function scrollToBottom(
  content: HTMLElement | null,
  bar: HTMLElement | null,
  timer: LandingTimer
): void {
  cancelLanding(timer);
  timer.current = setTimeout(() => {
    timer.current = null;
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
  }, 300);
}

function cancelLanding(timer: LandingTimer): void {
  if (timer.current !== null) clearTimeout(timer.current);
  timer.current = null;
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
  /** Who sent a user-role message; only "human" is the person. */
  sender?: Sender;
  /** The page's own send id, on a message that went over the socket. */
  sendId?: string;
  /** The uploaded image it was sent with (file name). */
  image?: string;
  /** The record of a slash command that ran. */
  command?: true;
  id?: number;
}

/** A user-role entry the person typed (not a peer, report or notice). */
export const isOwnMessage = (e: Entry | undefined): boolean => e?.role === "user" && isHumanSender(e.sender);

interface BootProps {
  name: string;
  initial?: SessionData | null;
}

export function label(e: Entry, hero?: string | null): string {
  if (e.role === "user") return senderLabel(e.sender);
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

      <MessageBody html={e.html} text={e.text} />
      <MessageImage name={e.image} />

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
    <MessageRow role={e.role || ""} sender={e.sender} label={label(e, hero)} entryKey={dataKey}>
      <EntryBody e={e} sessionName={sessionName} entryId={entryId} />
    </MessageRow>
  );
});

/**
 * Context-bar detection (was updateStuck): the most recent user entry that has
 * fully scrolled past the covered edge (the sticky stack's bottom) feeds the sticky indicator
 * React state. Guarded set — the post-paint effect runs every render.
 */

export function updateBar(
  root: HTMLElement | null,
  entries: Entry[],
  last: BarState
): BarState {
  if (!root) return null;
  // Throttle guard: skip DOM reads entirely when scroll position is unchanged
  // since the last pass (common during momentum/programmatic no-ops).
  const scrollY = typeof window !== "undefined" ? window.scrollY : 0;
  const cache =
    (root as any).__barCache ||
    ((root as any).__barCache = {
      scrollY: -1,
      els: null as NodeList | null,
      len: -1,
      entries: null as Entry[] | null,
      bar: undefined as BarState | undefined,
    });
  // Same bar for the same inputs: the throttle hit returns what the last pass
  // computed, not the caller's `last`. This runs inside setBar's updater, which
  // React may call twice (StrictMode, dev): returning `last` there handed the
  // second call the stale state and the bar never showed.
  const settle = (next: BarState): BarState => {
    cache.bar = next;
    return (next?.index ?? -1) === (last?.index ?? -1) && (next?.teaser ?? "") === (last?.teaser ?? "") ? last : next;
  };
  if (
    cache.scrollY === scrollY &&
    cache.len === entries.length &&
    cache.entries === entries
  )
    return cache.bar === undefined ? last : settle(cache.bar);
  cache.scrollY = scrollY;
  // The page (viewport) is the scroll container, so an entry is "fully
  // scrolled past" once its bottom is at/above the covered edge: the bottom
  // of the sticky stack over the viewport top. That is the context bar's
  // bottom (it keeps its box while hidden): stuck under the pinned nav bar
  // below lg (--sidebar-pin-h), at the top from lg (T12). Read from layout,
  // once per pass after the throttle; no bar (or above the viewport) -> 0.
  const contextBar = root.querySelector?.<HTMLElement>("#context-bar");
  const edge = Math.max(0, contextBar ? contextBar.getBoundingClientRect().bottom : 0);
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
    // The bar carries the person's label: only the person's own messages pin.
    const role = entries[i]?.role || el.dataset.role;
    const sender = entries[i]?.sender?.kind ?? el.dataset.sender;
    if (role !== "user" || (sender && sender !== "human")) continue;
    // offsetTop/offsetHeight avoid forced layout (getBoundingClientRect).
    if (el.offsetTop + el.offsetHeight <= scrollY + edge) candidate = i;
  }
  const picked: Entry | undefined =
    candidate >= 0 ? entries[candidate] : undefined;
  const next: BarState = picked
    ? { index: candidate, teaser: teaserOf(picked) }
    : null;
  return settle(next);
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

/**
 * A v4 UUID for one send. crypto.randomUUID exists only on https and localhost;
 * a phone on a plain-http LAN page has getRandomValues.
 */
function newSendId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** A typed slash command; a path ("/tmp/a.png is broken") is not one. */
const SLASH_COMMAND = /^\/[\w:.-]+(?:\s|$)/;
/** How long a sent message may take to show before its row says it has not. */
const OVERDUE_MS = 30000;

/** A bare command ("/clear") often leaves no trace, and holds no words of the
 *  person's that could be lost. */
const isBareCommand = (o: OptimisticEntry) => /^\S+$/.test(o.text) && SLASH_COMMAND.test(o.text);

/** A bare command typed before /clear: it has run, and nothing can follow it now. */
const isPastCommand = (o: OptimisticEntry, transcript: string | null) =>
  o.status === "sent" && o.outcome === "terminal" && isBareCommand(o) &&
  !!o.transcript && !!transcript && o.transcript !== transcript;

/** Where an entry must stand to be this row's message. Entry ids are transcript
 *  line numbers, the numbering of afterLine; indexes only serve entries without. */
function isAfterSend(o: OptimisticEntry, e: Entry, idx: number): boolean {
  if (typeof e.id !== "number") return idx >= o.baseCount;
  if (o.afterLine !== undefined) return e.id >= o.afterLine;
  return o.baseId !== undefined ? e.id > o.baseId : idx >= o.baseCount;
}

/**
 * The pending rows, given what the transcript shows now. What was sent is never
 * compared with what was recorded.
 *
 * - A send id clears exactly its own row, in any transcript of the session.
 * - A row typed into the terminal has no id. In transcript order, each message
 *   of the person's own without an id goes to the oldest such row sent before
 *   it, and is `claimed`: it clears that one row and no other, ever.
 * - A row whose outcome is not known yet is treated the same, but only hidden:
 *   nothing is claimed. The reply then settles it, or shows it again.
 * - A row known to be sent or held on the socket, or failed, waits.
 *
 * Some slash commands (/model) leave no message. So that such a row does not
 * take a later message, a message prefers a row that is not a command's. And
 * the record of a command that ran only ever goes to a command's row.
 */
function placeRows(
  rows: OptimisticEntry[],
  entries: Entry[],
  claimed: Set<string>,
  transcript: string | null
): OptimisticEntry[] {
  if (!rows.length) return rows;
  const ids = new Set(entries.map((e) => e.sendId).filter(Boolean));
  const left = rows.filter((o) => !ids.has(o.sendId) && !isPastCommand(o, transcript));
  const waiting = left.filter(
    (o) =>
      (o.outcome ? o.outcome === "terminal" || o.outcome === "unsubmitted" : o.status !== "failed") &&
      // After /clear, line numbers of the old transcript mean nothing.
      (!o.transcript || !transcript || o.transcript === transcript)
  );
  const settled = new Set<OptimisticEntry>();
  const hidden = new Set<OptimisticEntry>();
  entries.forEach((e, idx) => {
    if (!waiting.length || e.sendId || !isOwnMessage(e)) return;
    const key = typeof e.id === "number" ? String(e.id) : `#${idx}`;
    if (claimed.has(key)) return;
    const older = waiting.filter((o) => isAfterSend(o, e, idx));
    const isCommand = !!e.command;
    const row =
      older.find((o) => SLASH_COMMAND.test(o.text) === isCommand) ??
      (isCommand ? undefined : older[0]);
    if (!row) return;
    waiting.splice(waiting.indexOf(row), 1);
    if (row.outcome) {
      claimed.add(key);
      settled.add(row);
    } else hidden.add(row);
  });
  const next = left
    .filter((o) => !settled.has(o))
    .map((o) => (!!o.hidden === hidden.has(o) ? o : { ...o, hidden: hidden.has(o) }));
  return next.length === rows.length && next.every((o, i) => o === rows[i]) ? rows : next;
}

/**
 * The rows, given what the hold queue says about each send. Only the queue
 * decides what became of a held message: it may be discarded or fail while this
 * page just watches. A request in flight decides for itself.
 */
function applyQueue(
  rows: OptimisticEntry[],
  sends: Record<string, OptimisticEntry["queue"]>
): OptimisticEntry[] {
  let changed = false;
  const next = rows.map((o): OptimisticEntry => {
    if (o.status === "sending") return o;
    const queue = sends[o.sendId];
    if (queue) {
      if (o.status === "sent" && o.outcome === "held" && o.queue === queue) return o;
      changed = true;
      return { ...o, status: "sent", outcome: "held", queue, overdue: undefined };
    }
    // It was in the queue and has left it: delivered.
    if (o.outcome !== "held" || o.queue !== "queued") return o;
    changed = true;
    return { ...o, outcome: "sent", queue: undefined };
  });
  return changed ? next : rows;
}

/** Which transcript a payload is about: its session id, which names the file. */
function transcriptOf(data: any): string | null {
  const file = typeof data?.transcriptPath === "string" ? data.transcriptPath.split("/").pop() : "";
  return file?.replace(/\.jsonl$/, "") || data?.sessionId || null;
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
  // The rows as of now, not as of the last render: a stream push and a POST
  // reply in one tick both build on it. Written only by updateRows.
  const rowsRef = useRef<OptimisticEntry[]>(optimistic);
  /** Entries that cleared a typed row, by line number in transcriptRef's file. */
  const claimedRef = useRef<Set<string>>(new Set());
  const transcriptRef = useRef<string | null>(transcriptOf(initial?.data));
  // What the server is asked for. /clear gives the same process a new session
  // id, so from then on it is that id, not the one the page was opened with.
  const askRef = useRef<string>(name);
  /** The live process and session the page follows, as last reported. */
  const liveIdRef = useRef<{ process: string | null; sessionId: string | null }>({
    process: initial?.data?.process ?? null,
    sessionId: initial?.data?.sessionId ?? null,
  });
  /** The session the shown entries belong to: a fold loads its text by it. */
  const [entriesOf, setEntriesOf] = useState<string>(name);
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
  /** Every change to the rows, the entries or an outcome goes through here. */
  const updateRows = (change: (rows: OptimisticEntry[]) => OptimisticEntry[]) => {
    const next = placeRows(
      change(rowsRef.current),
      entriesRef.current,
      claimedRef.current,
      transcriptRef.current
    );
    // A row waits for its message for so long, then says it has not come. A
    // held one waits for the queue instead, without a limit.
    const waits = new Set(
      next.filter((o) => o.status === "sent" && o.outcome !== "held" && !o.overdue).map((o) => o.localId)
    );
    for (const [id, t] of optimisticTimers.current) {
      if (waits.has(id)) continue;
      clearTimeout(t);
      optimisticTimers.current.delete(id);
    }
    for (const id of waits) {
      if (!optimisticTimers.current.has(id))
        optimisticTimers.current.set(id, setTimeout(() => markOverdue(id), OVERDUE_MS));
    }
    if (next === rowsRef.current) return;
    rowsRef.current = next;
    setOptimistic(next);
  };
  const markOverdue = (localId: string) => {
    optimisticTimers.current.delete(localId);
    updateRows((rows) =>
      rows.flatMap((o): OptimisticEntry[] => {
        if (o.localId !== localId) return [o];
        if (isBareCommand(o)) return [];
        return [{ ...o, overdue: SLASH_COMMAND.test(o.text) ? "command" : "message" }];
      })
    );
  };
  const dismissRow = (localId: string) =>
    updateRows((rows) => rows.filter((o) => o.localId !== localId));
  const patchRow = (localId: string, patch: Partial<OptimisticEntry>) =>
    updateRows((rows) =>
      rows.map((o) => (o.localId === localId ? { ...o, ...patch } : o))
    );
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
  // Every landing goes through landBottom so the timer rules in scrollToBottom hold.
  const landingRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const landBottom = () =>
    scrollToBottom(contentRef.current, bottomBarRef.current, landingRef);
  useEffect(() => () => cancelLanding(landingRef), []);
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
    // A pending bottom landing would otherwise pull the view back down.
    cancelLanding(landingRef);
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
      // Every push carries it: an unchanged one must not re-render the page.
      setIdentity((prev) => {
        const sessionId = d.data.sessionId ? String(d.data.sessionId) : prev.sessionId;
        const cwd = d.data.cwd ? String(d.data.cwd) : prev.cwd;
        return sessionId === prev.sessionId && cwd === prev.cwd ? prev : { sessionId, cwd };
      });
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

  /** Note who the page talks to. The same process with another session id is
   *  /clear: ask for the new one from now on, also after a reload. */
  const followLive = (data: any) => {
    const next = { process: data?.process ?? null, sessionId: data?.sessionId ?? null };
    const last = liveIdRef.current;
    if (!next.sessionId) return;
    liveIdRef.current = next;
    if (!next.process || next.process !== last.process || !last.sessionId || next.sessionId === last.sessionId) return;
    const pathOf = (id: string) => "/my/session/" + encodeURIComponent(id);
    const { pathname, search, hash } = window.location;
    if (pathname === pathOf(askRef.current))
      window.history.replaceState(window.history.state, "", pathOf(next.sessionId) + search + hash);
    askRef.current = next.sessionId;
  };

  /** Forget how the last turn was stopped. */
  const clearStop = () => {
    setTurnStopped(false);
    setStopUnconfirmed(false);
    setDiscarded(0);
    setInterruptError(null);
  };

  /** New entries and the rows they settle, in one batch: a row and its message
   *  swap in one render. entriesRef moves now, so a second push in the same tick
   *  merges onto this one. */
  const showEntries = (next: Entry[], data?: unknown) => {
    const transcript = transcriptOf(data);
    if (transcript && transcript !== transcriptRef.current) {
      if (transcriptRef.current) {
        setEntriesOf(transcript);
        // Both point at rows of the old transcript, whose numbers start over.
        setPin(null);
        setBarOpen(null);
        // What became of a turn belongs to the conversation it was in. (Frozen
        // is about the process, which stays the same one.)
        clearStop();
        setChatStatus("");
      }
      transcriptRef.current = transcript;
      claimedRef.current.clear();
    }
    entriesRef.current = next;
    setEntries(next);
    updateRows((rows) => rows);
  };

  const applyEntries = (d: any) => {
    if (d.success && Array.isArray(d.data?.entries))
      showEntries(d.data.entries as Entry[], d.data);
  };

  /** Full catch-up: reload entries + state (initial paint, and on re-enabling). */
  const catchUp = async () => {
    if (!liveRef.current) return;
    try {
      const r = await fetch("/my/api/session?name=" + encodeURIComponent(askRef.current));
      const d = await r.json();
      if (!liveRef.current) return;
      applyEntries(d);
      applyMeta(d);
    } catch {}
  };

  useEffect(() => {
    if (!name) return;
    const streamUrl = () => {
      const { process } = liveIdRef.current;
      return (
        "/my/api/session/events?peers=1&name=" + encodeURIComponent(askRef.current) +
        (process ? "&process=" + encodeURIComponent(process) : "")
      );
    };
    const close = connectSseStream(
      streamUrl(),
      {
        onMessage: (payload) => {
          setPeersSettled(true);
          followLive((payload as { data?: unknown } | null)?.data);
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
                showEntries(mergeAppendedEntries(entriesRef.current, appended));
              }
            } else if (Array.isArray(d.data?.entries)) {
              setSnapshotSeen(true);
              showEntries(d.data.entries, d.data);
            }
            const sends = (d.data as { sends?: unknown } | undefined)?.sends;
            if (sends && typeof sends === "object")
              updateRows((rows) => applyQueue(rows, sends as Record<string, OptimisticEntry["queue"]>));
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
      },
      {},
      streamUrl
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
      landBottom();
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
    if (sc?.checked) landBottom();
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

  /** Where the transcript stands: a message sent now is recorded after it. */
  const positionNow = () => {
    const baseCount = entriesRef.current.length;
    const lastId = entriesRef.current[baseCount - 1]?.id;
    return {
      baseCount,
      baseId: typeof lastId === "number" ? lastId : undefined,
      transcript: transcriptRef.current ?? undefined,
    };
  };

  const sendMessage = async (rawText: string) => {
    const text = String(rawText || "").trim();
    if (!text || sending) return;
    const sendId = newSendId();
    const row: OptimisticEntry = {
      localId: "optimistic-" + sendId,
      sendId,
      text,
      ...positionNow(),
      status: "sending",
      imagePath: uploadedImage || undefined,
    };
    updateRows((rows) => [...rows, row]);
    const input = chatRef.current;
    if (input) input.value = "";
    // The text now lives in the optimistic entry (with its retry), so the
    // stored draft must not restore it a second time after a remount.
    writeDraft(name, "");
    setSendCount((n) => n + 1);
    await postRow(row);
  };

  /** POST one pending row, the first time or again: always its own id, text and image. */
  const postRow = async (row: OptimisticEntry) => {
    const { localId } = row;
    // Optimistically flag reconnecting until the send finishes. Keep the mobile
    // perf guard: don't flip state while the view is frozen.
    if (liveRef.current) {
      pendingSendRef.current = true;
      setReconnecting(true);
    }
    try {
      landBottom();
    } catch {}
    setSending(true);
    // The stop markers have done their job once a new message is on its way -
    // this message is the new turn the interrupt was clearing the way for.
    clearStop();
    try {
      // Submitting to a frozen session is exactly how it is thawed: delivery
      // SIGCONTs a stopped process, and the status stream clears the frozen
      // flag once the session reads as busy again.
      setChatStatus("sending...");
      const r = await fetch("/my/api/talk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: askRef.current,
          process: liveIdRef.current.process ?? undefined,
          message: row.text,
          image: row.imagePath,
          sendId: row.sendId,
        }),
      });
      const d = await r.json();
      const inner = d?.data;
      const how: Partial<OptimisticEntry> = {
        outcome: d.outcome,
        ...(typeof d.afterLine === "number" && { afterLine: d.afterLine }),
        ...(typeof inner?.sessionId === "string" && { transcript: inner.sessionId }),
      };
      if (d.success && inner?.success !== false) {
        setChatStatus("sent");
        // Only the image that went out: another may be attached by now.
        setUploadedImage((cur) => (cur === row.imagePath ? null : cur));
        patchRow(localId, { status: "sent", ...how });
      } else {
        setChatStatus(errorStatus(inner?.message || d.error || "failed"));
        patchRow(localId, { status: "failed", ...how });
      }
    } catch (e) {
      setChatStatus(errorStatus(String(e)));
      patchRow(localId, { status: "failed" });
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
    const item = rowsRef.current.find((o) => o.localId === localId);
    if (!item || sending) return;
    // The same send again, moved to the end. It keeps its id, so the server
    // acts on it once, and its base, since the first try may have been recorded.
    // One known not to be delivered was not, so it starts from here.
    const row: OptimisticEntry = {
      ...item,
      ...(isNotDelivered(item) && positionNow()),
      status: "sending",
      queue: undefined,
    };
    updateRows((rows) => [...rows.filter((o) => o.localId !== localId), row]);
    await postRow(row);
  };

  const interrupt = async () => {
    // Pressing again is allowed on purpose: a stop that did not take (still
    // busy, unconfirmed, or an error) can be retried. A lone Escape on an idle
    // session could exit the TUI, but that is guarded server-side: stopTurn
    // re-reads the live status and sends nothing when the session is already
    // idle ("nothing to stop"). Only one request is in flight at a time.
    if (interrupting) return;
    const conversation = transcriptRef.current;
    // The page may move on (/clear) before the answer comes: what it says about
    // the old conversation's turn is then not this one's news.
    const isHere = () => !conversation || conversation === transcriptRef.current;
    setInterrupting(true);
    setInterruptError(null);
    setChatStatus("interrupting...");
    try {
      // Stop the turn, not the process: the session keeps reading input and
      // the next submitted message starts a new turn.
      const r = await fetch("/my/api/session/interrupt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: askRef.current,
          process: liveIdRef.current.process ?? undefined,
        }),
      });
      const d = await r.json();
      if (d?.success) {
        // Last resort: the ladder left the process SIGSTOP'd. Reported, not
        // acted on - the next message the user sends is what thaws it.
        setFrozen(d?.frozen === true || d?.via === "sigstop");
        const here = isHere();
        setTurnStopped(here && d?.idle !== true);
        // Only the "now" path reports confirmation; null means "not in doubt".
        setStopUnconfirmed(here && d?.confirmed === false);
        setDiscarded((here && Number(d?.discarded)) || 0);
        if (Array.isArray(d?.discardedIds)) {
          const gone = new Set<string>(d.discardedIds);
          updateRows((rows) =>
            applyQueue(rows, Object.fromEntries(
              rows.map((o) => [o.sendId, gone.has(o.sendId) ? "discarded" : o.queue])
            ))
          );
        }
        setChatStatus(
          d?.idle
            ? "nothing to stop"
            : d?.confirmed === false
              ? "stop sent, unconfirmed"
              : "turn stopped"
        );
        try {
          const metaRes = await fetch(
            "/my/api/session?statusOnly=1&name=" + encodeURIComponent(askRef.current)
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
      } else if (isHere()) {
        // Honest failure: nothing was stopped, so say so where the user is
        // looking (the running row) as well as in the status line.
        setInterruptError(String(d?.error || "could not stop the turn"));
        setChatStatus(errorStatus(d?.error || "failed"));
      }
    } catch (e) {
      if (isHere()) {
        setInterruptError(String(e));
        setChatStatus(errorStatus(String(e)));
      }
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
  // What the open switcher shows (null while closed), for the snapshot taken
  // when this page is left; and the state to reopen with on a return.
  const switcherStateRef = useRef<SwitcherState | null>(null);
  const [switcherRestore, setSwitcherRestore] = useState<SwitcherState | null>(null);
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

  // The way back also keeps the switcher the page was left with.
  const here = useHerePath(`/my/session/${encodeURIComponent(name)}`);
  useReturnPoint(here, title, () => {
    const sw = switcherStateRef.current;
    return sw ? { switcher: { open: true, ...sw } } : undefined;
  });
  // A return (Back/Forward, a crumb, the Back chip) within the TTL reopens
  // the switcher with its filter and ring. A fresh visit never does.
  // The transcript still lands at its bottom (the route layout effect above).
  useEffect(() => {
    const sw = takeRestore(here)?.ui?.switcher as Partial<SwitcherState & { open: boolean }> | undefined;
    if (!sw || !sw.open) return;
    setSwitcherRestore({
      query: typeof sw.query === "string" ? sw.query : "",
      selectedKey: typeof sw.selectedKey === "string" ? sw.selectedKey : null,
      tab: sw.tab === "needs" ? "needs" : "all",
    });
    openSwitcher();
    // Mount only: the shell remounts the page for every navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={contentRef} className="p-3" id="message-window">
      {/* Below sm the name is middle-truncated so its suffix (-0f, -83)
          stays visible on narrow screens; screen readers always get the
          full name. */}
      <Breadcrumb
        className="mb-1 sm:gap-3"
        currentClassName="font-display min-w-0 truncate text-xl font-semibold sm:text-2xl"
        returnFor={here}
        items={[
          { label: "Sessions", href: "/my/sessions" },
          { label: title, title, mobileLabel: middleTruncate(title, H1_MOBILE_MAX) },
        ]}
      />
      <ProjectLine
        hero={hero}
        branch={currentLive?.branch}
        cwd={identity.cwd}
      />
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
            key={entriesOf}
            e={barEntry}
            sessionName={entriesOf}
            entryId={barEntry?.id ?? bar?.index}
          />
        )}
      </ContextBar>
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
            // Another transcript numbers its lines from 0 again: its rows must
            // not take over the fetched fold contents of the old ones.
            const key = entryKey(e, start + i);
            return (
              <Entry
                key={`${entriesOf}/${key}`}
                dataKey={key}
                e={e}
                sessionName={entriesOf}
                entryId={e.id ?? start + i}
                hero={hero}
              />
            );
          })}
          {optimistic.filter((o) => !o.hidden).map((o) => (
            <OptimisticEntryRow
              key={o.localId}
              entry={o}
              onRetry={retryOptimistic}
              onDismiss={dismissRow}
            />
          ))}
        </>
      )}
      {/* The chat window's tail: the running indicator (with Interrupt after it)
          in a wrapping row. After the entries and optimistic rows - the spot
          #chat-running always had - and before the bottom bar, so it scrolls
          with the conversation. Outside the transcript branch so it also
          shows while empty, and with a stable key so optimistic
          reconciliation never remounts it. */}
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
            // permission prompt) and never claims "Running". An unconfirmed
            // stop says just that: never "turn stopped" beside "not confirmed".
            // A frozen process keeps the busy presentation: its turn really is
            // mid-flight.
            phase={
              turnStopped && !frozen && meta.status !== "waiting"
                ? "stopped"
                : meta.status === "waiting"
                  ? "waiting"
                  : "busy"
            }
            unconfirmed={stopUnconfirmed}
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
      <div
        ref={bottomBarRef}
        className="bg-surface fixed right-0 bottom-0 left-0 z-20 py-2 lg:left-(--sidebar-edge)"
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
          <SwitcherStrip
            list={project.list}
            projectSize={initial?.data?.projectSize}
            projectPo={initial?.data?.projectPo}
            settled={peersSettled}
            cur={cur}
            state={project.state}
            now={now}
            expanded={switcherOpen}
            onOpen={openSwitcher}
          />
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
                  if (on) catchUp();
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
              onClick={landBottom}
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
          <ChatInput
            sessionId={name}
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
      <SessionSwitcher
        open={switcherOpen}
        onClose={() => {
          setSwitcherOpen(false);
          // A restore is for the reopening it caused, not for later openings.
          setSwitcherRestore(null);
        }}
        openerRef={switcherOpenerRef}
        initialQuery={switcherRestore?.query}
        initialSelectedKey={switcherRestore?.selectedKey}
        initialTab={switcherRestore?.tab}
        stateRef={switcherStateRef}
        list={project.list}
        cur={cur}
        state={project.state}
        now={now}
        cwd={identity.cwd}
        projectPo={initial?.data?.projectPo}
      />
    </div>
  );
}

// Hydration is performed automatically by the build shim (see tools/build-client.ts).
