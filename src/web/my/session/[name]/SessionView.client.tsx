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
import ShellStatus from "./ShellStatus.client";
import type { ShellInfo, ShellsMessage } from "../../../../lib/shells";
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
  sessionTitle,
  useNow,
  usePeerSessions,
} from "./project-sessions";
import { middleTruncate } from "../../../../lib/web/middle-truncate";
import {
  classifyWaiting,
  waitingSummary,
} from "../../../../lib/needs-you/waiting-text";
import SwitcherStrip from "./SwitcherStrip.client";
import SessionSwitcher from "./SessionSwitcher.client";
import { ProjectLine, useSwitcherShortcuts } from "./SwitcherNav.client";
import { RENDER_BATCH, entryKey, windowStart } from "./transcript-window";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, takeRestore, useReturnPoint } from "../../../../lib/web/return-point";

/** INFO: At 390px, 12 characters at text-xl (about 110px) leave room for the other header controls. */
export const H1_MOBILE_MAX = 12;

/** REASON: React warns about useLayoutEffect during SSR, so the server gets the plain effect. */
const useIsoLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * REASON: The preference lives outside the component because a session switch remounts it and would
 * reset the checkbox.
 */
let autoScrollOn = true;

/** INFO: Only tests call this, to start each case like a fresh page load. */
export function forgetAutoScroll(): void {
  autoScrollOn = true;
}

// REASON: requestAnimationFrame is missing in SSR and in some test DOMs, so a timeout replaces it
// there.
const scheduleFrame = (cb: () => void): number =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(() => cb())
    : (setTimeout(cb, 0) as unknown as number);
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  else clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

/**
 * REASON: The bottom padding of the content and the scroll target share this value, so that they
 * always agree.
 */
const BOTTOM_BAR_GAP = 8;

/**
 * INFO: The rows of the transcript column in render order, with the running indicator last. The fixed
 * bottom bar is left out because it is not in the flow.
 */
const TAIL_SELECTOR = "[data-entry-key], [data-optimistic], [data-running-row]";

type LandingTimer = { current: ReturnType<typeof setTimeout> | null };

/**
 * REASON: The bar is measured here because the padding of the content follows a change of its height
 * one frame late. The delayed scroll lives in `timer`, so that a newer scroll, an unmount or a jump
 * to the top can cancel it.
 */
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

interface Entry {
  role?: string;
  html?: string;
  text?: string;
  tools?: any[];
  thinking?: string;
  hasThinking?: boolean;
  /** INFO: The step was aborted, so the text ends early. */
  truncated?: boolean;
  /** INFO: Only "human" is the person; a user-role message can also come from a peer or a report. */
  sender?: Sender;
  /** INFO: The send id of the page, on a message that went over the socket. */
  sendId?: string;
  /** INFO: The file name of the uploaded image. */
  image?: string;
  /** INFO: Set on the record of a slash command that ran. */
  command?: true;
  id?: number;
}

/** INFO: A user-role entry can also be a message from a peer, a report or a notice. */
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

/**
 * REASON: The transcript and the expand panel of the context chip share this, so it must not change
 * the outer layout.
 */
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
  /** REASON: The key finds the row again when older rows mount above it. */
  dataKey?: string;
}) {
  return (
    <MessageRow role={e.role || ""} sender={e.sender} label={label(e, hero)} entryKey={dataKey}>
      <EntryBody e={e} sessionName={sessionName} entryId={entryId} />
    </MessageRow>
  );
});

/**
 * INFO: The bar shows the newest message of the person that has scrolled fully past the bottom of the
 * sticky stack.
 */
export function updateBar(
  root: HTMLElement | null,
  entries: Entry[],
  last: BarState
): BarState {
  if (!root) return null;
  // REASON: The DOM is not read again when the scroll position and the entries are unchanged, because
  // that read is slow during a momentum scroll.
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
  // REASON: React can call the state updater twice in StrictMode. The cached bar is returned, because
  // `last` would give the second call the old state and the bar would never show.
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
  // INFO: An entry has scrolled past when its bottom is at or above the bottom of the context bar. The
  // bar sticks under the pinned nav bar below lg and at the top from lg, and it keeps its box while
  // hidden.
  const contextBar = root.querySelector?.<HTMLElement>("#context-bar");
  const edge = Math.max(0, contextBar ? contextBar.getBoundingClientRect().bottom : 0);
  if (!cache.els || cache.entries !== entries || cache.len !== entries.length) {
    // REASON: The running indicator and the optimistic rows also use the .entry class, and counting
    // them would shift the index that pairs a row with `entries`.
    cache.els = root.querySelectorAll<HTMLElement>(".entry[data-entry-key]");
    cache.len = entries.length;
    cache.entries = entries;
  }
  const els = cache.els as NodeListOf<HTMLElement>;
  let candidate = -1;
  for (let i = 0; i < els.length; i++) {
    const el = els.item(i);
    if (!el) continue;
    // REASON: The bar carries the label of the person, so only the person's own messages are shown in
    // it.
    const role = entries[i]?.role || el.dataset.role;
    const sender = entries[i]?.sender?.kind ?? el.dataset.sender;
    if (role !== "user" || (sender && sender !== "human")) continue;
    // REASON: offsetTop and offsetHeight replace a getBoundingClientRect call for every row.
    if (el.offsetTop + el.offsetHeight <= scrollY + edge) candidate = i;
  }
  const picked: Entry | undefined =
    candidate >= 0 ? entries[candidate] : undefined;
  const next: BarState = picked
    ? { index: candidate, teaser: teaserOf(picked) }
    : null;
  return settle(next);
}

/** INFO: An appended entry replaces the one with the same transcript id; the file order is kept. */
function mergeAppendedEntries(current: Entry[], appended: Entry[]): Entry[] {
  const merged = new Map<string | symbol, Entry>();
  const keyOf = (e: Entry): string | symbol =>
    e?.id === undefined || e?.id === null ? Symbol() : String(e.id);
  for (const e of current) merged.set(keyOf(e), e);
  for (const e of appended) merged.set(keyOf(e), e);
  return Array.from(merged.values());
}

/**
 * REASON: crypto.randomUUID exists only on https and localhost, and a phone can open the page over
 * plain http, where only getRandomValues works.
 */
function newSendId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** INFO: A path such as "/tmp/a.png is broken" does not match. */
const SLASH_COMMAND = /^\/[\w:.-]+(?:\s|$)/;
/** INFO: Milliseconds until the row of a sent message says that the message has not shown up. */
const OVERDUE_MS = 30000;

/**
 * REASON: A bare command such as "/clear" often leaves no trace in the transcript, and it holds no
 * words that could be lost.
 */
const isBareCommand = (o: OptimisticEntry) => /^\S+$/.test(o.text) && SLASH_COMMAND.test(o.text);

/** REASON: A bare command typed before a /clear has run, and no later entry can belong to it. */
const isPastCommand = (o: OptimisticEntry, transcript: string | null) =>
  o.status === "sent" && o.outcome === "terminal" && isBareCommand(o) &&
  !!o.transcript && !!transcript && o.transcript !== transcript;

/**
 * INFO: Entry ids and `afterLine` are line numbers of the transcript. Indexes are used only for
 * entries without an id.
 */
function isAfterSend(o: OptimisticEntry, e: Entry, idx: number): boolean {
  if (typeof e.id !== "number") return idx >= o.baseCount;
  if (o.afterLine !== undefined) return e.id >= o.afterLine;
  return o.baseId !== undefined ? e.id > o.baseId : idx >= o.baseCount;
}

/**
 * REASON: Sent text is never compared with recorded text. A send id clears its own row, and a message
 * without one clears the oldest typed row before it. A command like /model leaves no message, so a
 * message prefers other rows.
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
      // REASON: After a /clear the line numbers of the old transcript mean nothing.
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
 * REASON: Only the queue knows what became of a held message, because it can be discarded or fail
 * while the page just watches. A row whose request is still running is left alone.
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
    // INFO: The message was in the queue and has left it, so it was delivered.
    if (o.outcome !== "held" || o.queue !== "queued") return o;
    changed = true;
    return { ...o, outcome: "sent", queue: undefined };
  });
  return changed ? next : rows;
}

const NOT_FOUND_TEXT =
  "This session is not running and has no saved messages. It ended before its first message, or it is still starting.";

/** INFO: The session id names the transcript file. */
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
    /** INFO: The `updatedAt` value of the session file. */
    updatedAt?: number | string | null;
    /** REASON: The time of the last status change tells an old waiting reason from a new one. */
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
  // REASON: Only the running indicator shows chat feedback, so a status error goes there.
  const chatStatusParsed = parseStatus(chatStatus);
  // INFO: The session switcher finds the current session and its project by these values.
  const [identity, setIdentity] = useState<{
    sessionId: string | null;
    cwd: string | null;
  }>({
    sessionId: initial?.data?.sessionId ?? null,
    cwd: initial?.data?.cwd ?? null,
  });
  const [uploadedImage, setUploadedImage] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<OptimisticEntry[]>([]);
  // REASON: A stream push and a POST reply in the same tick must build on each other, so the rows are
  // kept in a ref. Only updateRows writes it.
  const rowsRef = useRef<OptimisticEntry[]>(optimistic);
  /** INFO: Line numbers, in the file of transcriptRef, of the entries that already cleared a typed row. */
  const claimedRef = useRef<Set<string>>(new Set());
  const transcriptRef = useRef<string | null>(transcriptOf(initial?.data));
  // REASON: A /clear gives the same process a new session id, and from then on the server is asked for
  // that id.
  const askRef = useRef<string>(name);
  const liveIdRef = useRef<{ process: string | null; sessionId: string | null }>({
    process: initial?.data?.process ?? null,
    sessionId: initial?.data?.sessionId ?? null,
  });
  /** INFO: The session of the shown entries. A fold loads its text by it. */
  const [entriesOf, setEntriesOf] = useState<string>(name);
  const optimisticTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  useEffect(() => {
    return () => {
      for (const t of optimisticTimers.current.values()) clearTimeout(t);
      optimisticTimers.current.clear();
    };
  }, []);
  /** REASON: All changes go through here, so that rows and entries are always matched again. */
  const updateRows = (change: (rows: OptimisticEntry[]) => OptimisticEntry[]) => {
    const next = placeRows(
      change(rowsRef.current),
      entriesRef.current,
      claimedRef.current,
      transcriptRef.current
    );
    // REASON: A held message waits for the queue without a limit, so it gets no timer.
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
  // REASON: The input lines up with the transcript at every breakpoint because the bar copies its side
  // padding. The bar uses its own p-2 padding while this is null.
  const [gutter, setGutter] = useState<string | null>(null);
  // REASON: A change of this count tells ChatInput to reset its height after a send.
  const [sendCount, setSendCount] = useState(0);
  const [interrupting, setInterrupting] = useState(false);
  // INFO: The turn was stopped but the process is not frozen, so the next message starts a new turn.
  const [turnStopped, setTurnStopped] = useState(false);
  // REASON: The process was left in SIGSTOP. The page shows this but offers no control, because the
  // next message wakes it. The first value comes from the server, so that it survives a reload.
  const [frozen, setFrozen] = useState(
    () => !!initial?.success && initial.data?.stopped === true
  );
  // REASON: An unconfirmed stop has its own state because it must not be shown as a stopped turn.
  const [stopUnconfirmed, setStopUnconfirmed] = useState(false);
  // REASON: The user queued these messages, so the page must say how many were discarded.
  const [discarded, setDiscarded] = useState(0);
  const [interruptError, setInterruptError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  // REASON: A sent message makes SSE push an unchanged snapshot, which must not clear the
  // "reconnecting" state before the POST ends.
  const pendingSendRef = useRef(false);

  const contentRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  // REASON: Every scroll to the bottom uses this one timer, so that it can be replaced or cancelled.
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

  // REASON: Only the newest entries are mounted. `pin` is the key of the oldest mounted row, so new
  // entries never unmount what the user is reading.
  const [pin, setPin] = useState<string | null>(null);
  const start = windowStart(entries, pin);
  const shown = useMemo(
    () => (start > 0 ? entries.slice(start) : entries),
    [entries, start]
  );
  // REASON: The context bar pairs mounted rows with entries by index, so it reads the mounted part and
  // not the full list.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const first = entries[start];
    if (!first) return;
    const key = entryKey(first, start);
    if (key !== pin) setPin(key);
  }, [entries, start, pin]);

  // REASON: Older rows mount above the text that the user is reading, so the offset of the first row
  // is stored and restored. The browser's own anchoring is off meanwhile, or the two would add up.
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
    // REASON: Only the path with an anchor turns the browser's anchoring on again, so without one it
    // must stay on.
    const scroller = document.scrollingElement as HTMLElement | null;
    if (scroller && el) scroller.style.overflowAnchor = "none";
    // REASON: bar.index points into `shown`, and this change shifts that list.
    setBarOpen(null);
    setPin(entryKey(entries[next], next));
  };
  const loadEarlierRef = useRef(loadEarlier);
  loadEarlierRef.current = loadEarlier;
  // REASON: The whole history is mounted before the scroll to 0. Otherwise the top sentinel would
  // mount one batch, and the anchoring would hold the view away from the top.
  const topRequestRef = useRef(false);
  const goTop = () => {
    // REASON: A pending scroll to the bottom would pull the view down again.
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
      // INFO: The full history is mounted here, so the view goes to its first entry without anchoring.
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

  // REASON: The sentinel is on the screen for a moment at first paint, so older rows load only after
  // real user input. Otherwise the whole transcript would load.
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
  useEffect(() => {
    if (barOpen !== null && (!bar || bar.index !== barOpen)) setBarOpen(null);
  }, [bar, barOpen]);
  // REASON: A remount must keep the checkbox as the user left it.
  const [autoScroll, setAutoScroll] = useState(() => autoScrollOn);
  // REASON: Nothing on the page moves while auto-scroll is off, because the user is reading the
  // history.
  const liveRef = useRef(autoScrollOn);
  // REASON: A switch within the project starts with the chips of the last page, and a fresh load with
  // the list from the server. recallPeers returns nothing during SSR, so hydration matches.
  const ssrPeers = (initial?.data?.peers as PeerSummary[] | undefined) ?? null;
  /** INFO: null means that the server sent no shells, and the status is then shown without them. */
  const [shells, setShells] = useState<ShellInfo[] | null>(null);
  const [peers, setPeers] = useState<PeerSummary[] | null>(
    () =>
      recallPeers({
        sessionId: (initial?.data?.sessionId as string | undefined) ?? null,
        name,
      }) ?? ssrPeers
  );
  // REASON: An older server sends no peers. Once the stream has answered without a list, the
  // placeholder must go.
  const notFound = initial?.success === false && initial.error === "session not found";
  const [peersSettled, setPeersSettled] = useState(notFound);
  // REASON: An empty list means "no messages yet" only after the server has answered.
  const [snapshotSeen, setSnapshotSeen] = useState(false);
  // INFO: The reason why there is nothing to load. The stream would only repeat it.
  const [notLoaded, setNotLoaded] = useState<string | null>(notFound ? NOT_FOUND_TEXT : null);

  const sameMeta = (a: typeof meta, b: typeof meta) =>
    a.success === b.success &&
    a.online === b.online &&
    a.status === b.status &&
    a.waitingFor === b.waitingFor &&
    a.updatedAt === b.updatedAt &&
    a.statusUpdatedAt === b.statusUpdatedAt;

  const applyMeta = (d: any) => {
    if (d.data?.sessionId || d.data?.cwd) {
      // REASON: Every push carries the identity, and an unchanged one must not render the page again.
      setIdentity((prev) => {
        const sessionId = d.data.sessionId ? String(d.data.sessionId) : prev.sessionId;
        const cwd = d.data.cwd ? String(d.data.cwd) : prev.cwd;
        return sessionId === prev.sessionId && cwd === prev.cwd ? prev : { sessionId, cwd };
      });
    }
    // REASON: SSE pushes do not carry `stopped`, so a missing field leaves the frozen flag as it is.
    if (typeof d.data?.stopped === "boolean") setFrozen(d.data.stopped);
    // REASON: A status-only refresh has no `hero`, so the last known one is kept.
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
    // REASON: An identical push must not cause a render.
    setMeta((prev) => (sameMeta(prev, next) ? prev : next));
    // REASON: A successful answer proves the connection, even if SSE never comes back.
    if (!pendingSendRef.current)
      setReconnecting((prev) => (prev ? false : prev));
  };

  /**
   * REASON: The same process with another session id means a /clear, so the page asks for the new id
   * from now on, also after a reload.
   */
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

  const clearStop = () => {
    setTurnStopped(false);
    setStopUnconfirmed(false);
    setDiscarded(0);
    setInterruptError(null);
  };

  /**
   * REASON: A row and its message must swap in one render, so both change in one batch. entriesRef is
   * set at once, so that a second push in the same tick builds on it.
   */
  const showEntries = (next: Entry[], data?: unknown) => {
    const transcript = transcriptOf(data);
    if (transcript && transcript !== transcriptRef.current) {
      if (transcriptRef.current) {
        setEntriesOf(transcript);
        // REASON: Both point at rows of the old transcript, and the new one counts from the start.
        setPin(null);
        setBarOpen(null);
        // REASON: How a turn was stopped belongs to its own conversation. The frozen flag stays,
        // because it is about the process.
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

  const catchUp = async () => {
    if (!liveRef.current || notFound) return;
    try {
      const r = await fetch("/my/api/session?name=" + encodeURIComponent(askRef.current));
      const d = await r.json();
      if (!liveRef.current) return;
      applyEntries(d);
      applyMeta(d);
    } catch {}
  };

  useEffect(() => {
    if (!name || notFound) return;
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
          // REASON: Shell news is also taken while auto-scroll is off, because an ended shell must not
          // seem to run on.
          if ((payload as Partial<ShellsMessage> | null)?.type === "shells") {
            setShells((payload as ShellsMessage).shells);
            return;
          }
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
            // REASON: The peers come with every push, so an equal list keeps the old array and causes
            // no render.
            if (Array.isArray(peerList)) {
              const nextPeers = peerList as PeerSummary[];
              // REASON: An ended session must not appear as a live chip on the next page.
              const self = { sessionId: liveIdRef.current.sessionId, name };
              rememberPeers(d.data?.online === false ? nextPeers.filter((p) => !isCurrent(p, self)) : nextPeers);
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
        onHttpError: (error) => {
          setPeersSettled(true);
          // INFO: The stream reader gives up here, so nothing more will come.
          setNotLoaded(/404/.test(error.message) ? NOT_FOUND_TEXT : "The messages could not be loaded. Reload the page to try again.");
          if (liveRef.current) setReconnecting(false);
        },
        onDisconnect: () => {
          // REASON: The placeholder must not wait for a stream that never connected. A later push
          // still fills the chips.
          setPeersSettled(true);
          if (liveRef.current) setReconnecting(true);
        },
      },
      {},
      streamUrl
    );
    return close;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  // REASON: The scroll handler runs once per frame, because reading the layout more often is slow on
  // mobile Safari.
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

  // REASON: The bottom bar is fixed, so the content gets its height as padding and is never hidden
  // behind it.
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
        // INFO: The gutter is the offset of the message window inside #root plus its own padding. A
        // DOM without getComputedStyle keeps the fallback padding.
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

  useEffect(() => {
    if (!liveRef.current) return;
    setBar((b) => updateBar(contentRef.current, shown, b));
  }, [shown]);

  // REASON: Only new entries scroll the page. A change of the context bar must not move the view while
  // the user reads.
  useEffect(() => {
    const root = contentRef.current;
    const sc = autoscrollRef.current;
    if (!root) return;
    if (sc?.checked) {
      landBottom();
      return;
    }
  }, [entries]);

  // REASON: The scroll is requested in a layout effect after a session switch, because the shell does
  // not scroll to the top then. The route is the key, since a switch on the same route causes no
  // remount.
  const route = initial?.data?.name ?? name;
  useIsoLayoutEffect(() => {
    const sc = autoscrollRef.current;
    if (sc?.checked) landBottom();
  }, [route]);

  // REASON: RunningIndicator shows only for busy and waiting, so without this an idle session would
  // show no status.
  const status = meta.status || "idle";
  // REASON: The clock is null until the client knows it, so that SSR and hydration match.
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
  // INFO: Claude Code's status "shell" means idle with a background shell.
  const shownStatus = status === "shell" && shells ? "idle" : status;
  const waitingReason = waiting ? ` — ${waitingSummary(waiting)}` : "";
  const stateText = reconnecting
    ? "🔄 reconnecting…"
    : !meta.success
      ? "⚠️ unavailable"
      : status === "offline"
        ? `${onlineEmoji(false)} offline`
        : `${statusEmoji(shownStatus)} ${shownStatus}${waitingReason} · ${onlineEmoji(meta.online)} ${meta.online ? "online" : "offline"}`;
  const chatOpen = meta.success && meta.online;
  // REASON: A confirmed stop has nothing to retry, so only a stop in doubt offers another press.
  const stopRetryable = turnStopped && (stopUnconfirmed || !!interruptError);

  // REASON: A session that runs again was woken or has a new turn, so the marks of the old stop no
  // longer apply.
  useEffect(() => {
    if (meta.status === "busy" || meta.status === "waiting") {
      setFrozen(false);
      setTurnStopped(false);
      setStopUnconfirmed(false);
      setDiscarded(0);
    }
  }, [meta.status]);

  /** INFO: A message sent now is recorded after this position. */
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
    // REASON: The text is now in the optimistic row, so a saved draft would bring it back a second
    // time.
    writeDraft(name, "");
    setSendCount((n) => n + 1);
    await postRow(row);
  };

  /** INFO: A retry sends the same id, text and image as the first try. */
  const postRow = async (row: OptimisticEntry) => {
    const { localId } = row;
    // REASON: The state must not change while auto-scroll is off, so "reconnecting" is set only when
    // the page is live.
    if (liveRef.current) {
      pendingSendRef.current = true;
      setReconnecting(true);
    }
    try {
      landBottom();
    } catch {}
    setSending(true);
    // REASON: The new message starts the next turn, so the marks of the last stop go away.
    clearStop();
    try {
      // REASON: A frozen session can be sent to, because the delivery wakes it with SIGCONT. The
      // status stream then clears the flag.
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
        // REASON: The user can attach another image during the send, so only the one that was sent is
        // cleared.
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
    // REASON: The row keeps its id so that the server acts on it only once, and its position because
    // the first try may have been recorded. A row known as not delivered gets a new position.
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
    // REASON: A stop that did not work can be retried. A repeat press cannot send Escape to an idle
    // session, which could exit the TUI, because stopTurn re-reads the live status first.
    if (interrupting) return;
    const conversation = transcriptRef.current;
    // REASON: After a /clear the page can show another conversation when the answer comes, and the
    // answer is about the old one.
    const isHere = () => !conversation || conversation === transcriptRef.current;
    setInterrupting(true);
    setInterruptError(null);
    setChatStatus("interrupting...");
    try {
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
        // INFO: The process was left in SIGSTOP; the next message that the user sends wakes it.
        setFrozen(d?.frozen === true || d?.via === "sigstop");
        const here = isHere();
        // REASON: Claude waits on a foreground command, so ending one ends its turn, even when the
        // server then finds the session idle.
        const nothingStopped = d?.idle === true && !d?.commandsStopped;
        setTurnStopped(here && !nothingStopped);
        // INFO: `confirmed` is null when the stop is not in doubt.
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
          nothingStopped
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
            // INFO: The session API sets `stopped` only for a process in SIGSTOP, not for a stopped turn.
            if (metaJson.data?.stopped === true) setFrozen(true);
            if (metaJson.data?.hero !== undefined)
              setHero(normalizeText(String(metaJson.data.hero ?? "")) || null);
          }
        } catch {}
      } else if (isHere()) {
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

  // INFO: bar.index points into the mounted part of the entries.
  const barEntry: Entry | undefined =
    bar && barOpen === bar.index ? shown[bar.index] : undefined;

  // REASON: The chip of the current session takes its status from `meta`, because the server caches
  // the peers list for a while and it could disagree with the badge.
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
  const [shellOpen, setShellOpen] = useState(false);
  /** REASON: The process is sent too, so that the shell is still found after a /clear. */
  const askShell = () => {
    const { process } = liveIdRef.current;
    return { name: askRef.current, ...(process && { process }) };
  };
  // REASON: Safari does not focus a button on a click, so the opener is stored to give the focus back
  // on close.
  const switcherOpenerRef = useRef<HTMLElement | null>(null);
  const openSwitcher = (opener?: HTMLElement | null) => {
    switcherOpenerRef.current = opener ?? null;
    // REASON: Only one overlay may be open at a time.
    setShellOpen(false);
    setSwitcherOpen(true);
  };
  /** REASON: The page shows offline at once, because pushes are ignored while auto-scroll is off. */
  const currentStopped = () => {
    // REASON: The page may have been opened by name, which can now match another session.
    if (liveIdRef.current.sessionId) askRef.current = liveIdRef.current.sessionId;
    rememberPeers(peers?.filter((p) => !isCurrent(p, cur)));
    clearStop();
    setFrozen(false);
    setMeta({ success: true, online: false, status: "offline", waitingFor: null, updatedAt: null, statusUpdatedAt: null });
    closeSwitcher();
  };
  const closeSwitcher = () => {
    setSwitcherOpen(false);
    // REASON: The restored state is only for the return that caused it, not for later openings.
    setSwitcherRestore(null);
  };
  // INFO: What the open switcher shows, or null while it is closed. It is saved when the page is left
  // and restored on a return.
  const switcherStateRef = useRef<SwitcherState | null>(null);
  const [switcherRestore, setSwitcherRestore] = useState<SwitcherState | null>(null);
  const cur = { sessionId: identity.sessionId, name };
  useSwitcherShortcuts({
    list: project.list,
    cur,
    expanded: switcherOpen || shellOpen,
    onOpen: openSwitcher,
  });
  const currentLive = project.list.find((s) => isCurrent(s, cur));
  const title = sessionTitle(name, initial);

  // REASON: The state of the switcher is saved with the return point, so that a return shows it again.
  const here = useHerePath(`/my/session/${encodeURIComponent(name)}`);
  useReturnPoint(here, title, () => {
    const sw = switcherStateRef.current;
    return sw ? { switcher: { open: true, ...sw } } : undefined;
  });
  // INFO: A return within the time limit opens the switcher again with its filter and selection. A
  // fresh visit does not.
  useEffect(() => {
    const sw = takeRestore(here)?.ui?.switcher as Partial<SwitcherState & { open: boolean }> | undefined;
    if (!sw || !sw.open) return;
    setSwitcherRestore({
      query: typeof sw.query === "string" ? sw.query : "",
      selectedKey: typeof sw.selectedKey === "string" ? sw.selectedKey : null,
      tab: sw.tab === "needs" ? "needs" : "all",
    });
    openSwitcher();
    // REASON: This runs only on mount, because the shell remounts the page for every navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={contentRef} className="p-3" id="message-window">
      {/* REASON: The end of a name (-0f, -83) tells sessions apart, so a narrow screen cuts the
          middle. Screen readers get the full name. */}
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
          {/* REASON: The server has read the whole transcript of an offline session, so an empty
              list is final. */}
          {meta.success && !meta.online
            ? "This session ended without any messages."
            : (notLoaded ?? (snapshotSeen ? "No messages yet." : "Loading session transcript..."))}
        </p>
      ) : (
        <>
          {hasEarlier && (
            // INFO: The sentinel loads older rows on scroll; the button does the same for the
            // keyboard.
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
            // REASON: A stable key keeps the DOM and the open folds of a row. It includes the
            // transcript, because a new one counts from 0 and must not take over the folds of the old
            // one.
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
      {/* REASON: The row is outside the transcript branch so that it also shows without entries.
          Its stable key keeps it mounted when optimistic rows settle. */}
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
            // REASON: A confirmed stop is newer than the last status, so it wins over "busy".
            // "waiting" is kept because it names what the user must do, and a frozen turn stays "busy"
            // because it is not over.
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
          {/* REASON: A session that waits on a permission prompt has a live turn, so it gets the
              button too. */}
          {(meta.status === "busy" ||
            meta.status === "waiting" ||
            interrupting) && (
            <button
              id="chat-interrupt"
              type="button"
              className="border-border bg-surface text-text-primary hover:bg-border/30 focus-visible:ring-accent-collaboration focus-visible:ring-offset-surface min-h-10 shrink-0 cursor-pointer rounded-lg border px-3 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:opacity-50"
              onClick={interrupt}
              // REASON: The button stays enabled so that a stop can be retried. stopTurn reads the
              // live status first and sends no Escape to an idle session, which could exit the TUI.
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
          {/* REASON: This text is not shown for a frozen process, because there the next message
              also continues the old turn. */}
          {turnStopped &&
            !frozen &&
            (stopUnconfirmed ? (
              // REASON: The session did not go idle in time, so the text must not say that the turn
              // was stopped.
              <span id="turn-stopped" className="text-orange shrink-0 text-xs">
                ⏹ stop sent · not confirmed — the session may still be working ·
                check the transcript
              </span>
            ) : (
              // REASON: The discarded messages are the user's own, so their number is shown.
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
          {/* REASON: The next message wakes the process and its old turn, and the user must know
              that before sending. */}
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
        {/* REASON: The bar spans the window for its background, so its controls need the measured
            inset of the message window to line up with the transcript. */}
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
            <label className="text-text-muted focus-within:ring-accent-collaboration/25 flex h-8 min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs whitespace-nowrap focus-within:ring-2">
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
            <ShellStatus
              text={stateText}
              status={shownStatus}
              waiting={waiting}
              live={chatOpen && !reconnecting}
              shells={shells}
              ask={askShell}
              cwd={identity.cwd}
              open={shellOpen}
              onOpenChange={setShellOpen}
            />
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
        onClose={closeSwitcher}
        currentProcess={() => liveIdRef.current.process}
        onCurrentStopped={currentStopped}
        openerRef={switcherOpenerRef}
        initialQuery={switcherRestore?.query}
        initialSelectedKey={switcherRestore?.selectedKey}
        initialTab={switcherRestore?.tab}
        stateRef={switcherStateRef}
        list={project.list}
        cur={cur}
        // REASON: Once the stream has answered without a list nothing more will come, so the switcher
        // must not say that it is loading.
        state={peersSettled ? "ready" : project.state}
        now={now}
        cwd={identity.cwd}
        projectPo={initial?.data?.projectPo}
      />
    </div>
  );
}

// INFO: The build shim in tools/build-client.ts hydrates this component.
