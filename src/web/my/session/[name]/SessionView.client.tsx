"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import MdContent from "../../../components/MdContent";
import type { SessionData } from "./session-data";
import { onlineEmoji, statusEmoji } from "./store";
import ChatInput from "./ChatInput.client";
import { prettyJson, tryPrettyJson } from "../../../../lib/output/json";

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
  id?: number;
}

interface OptimisticEntry {
  localId: string;
  text: string;
  baseCount: number;
  status: "sending" | "sent" | "failed";
}

function normalizeText(v: unknown): string {
  return String(v ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

interface BootProps {
  name: string;
  initial?: SessionData | null;
}

/** Pinned context indicator: most recent user entry fully scrolled past. */
type BarState = { index: number; teaser: string } | null;

export function label(e: Entry): string {
  if (e.role === "user") return "❯ You";
  if (e.role === "system") return "📋 Recap";
  return "⏺ Claude";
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

/** Shared lazy-fetch state for a fold: mounts its body on first open and
 *  fetches on demand when the payload wasn't shipped initially. */
function useLazyFold(
  initialFetched: boolean,
  canFetch: boolean,
  doFetch: () => Promise<void>
) {
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetched, setFetched] = useState(initialFetched);
  const fetchingRef = useRef(false);
  const run = useCallback(async () => {
    if (!canFetch) {
      setFetched(true);
      return;
    }
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    setLoading(true);
    try {
      await doFetch();
    } catch {
      // ignore; keep empty
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
  }, [canFetch, doFetch]);
  const onToggle = useCallback(
    async (ev: any) => {
      if (!ev.currentTarget.open) return;
      setLoaded(true);
      if (fetched) return;
      if (!canFetch) {
        setFetched(true);
        return;
      }
      await run();
      setFetched(true);
    },
    [fetched, canFetch, run]
  );
  const refetch = useCallback(async () => {
    if (loading || !canFetch) return;
    await run();
  }, [loading, canFetch, run]);
  return { loaded, loading, fetched, setFetched, onToggle, refetch };
}

/** A tool-call fold; its body (input + result) mounts on first open, and the
 *  result is fetched on demand if it wasn't shipped in the initial payload. */
function ToolFold({ tool, sessionName }: { tool: any; sessionName?: string }) {
  const [input, setInput] = useState<any>(tool.input);
  const [result, setResult] = useState<string | undefined>(tool.result);
  const [resultHtml, setResultHtml] = useState<string | undefined>(
    tool.resultHtml
  );
  const canFetch = !!(tool.id && sessionName);
  const fetchResult = useCallback(async () => {
    if (!tool.id || !sessionName) return;
    const r = await fetch(
      `/my/api/session/tool-result?name=${encodeURIComponent(sessionName)}&toolId=${encodeURIComponent(tool.id)}`
    );
    const d = await r.json();
    if (d?.success) {
      setInput(d.input);
      setResult(d.result);
      setResultHtml(d.resultHtml);
    }
  }, [tool.id, sessionName]);
  const { loaded, loading, fetched, setFetched, onToggle, refetch } =
    useLazyFold(
      !!(tool.input || tool.result || tool.resultHtml),
      canFetch,
      fetchResult
    );
  useEffect(() => {
    if (tool.input || tool.result || tool.resultHtml) setFetched(true);
  }, [tool.input, tool.result, tool.resultHtml]);
  return (
    <details
      className="border-border mt-1 rounded-sm border p-2 pl-4"
      onToggle={onToggle}
    >
      <summary>CLICK TO SEE {tool.name || "tool"}</summary>
      {loaded && (
        <>
          {fetched && tool.id && sessionName && (
            <button
              type="button"
              onClick={refetch}
              disabled={loading}
              className="text-text-muted border-border mt-1 cursor-pointer rounded-sm border px-2 py-0.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? "Updating…" : "Update"}
            </button>
          )}
          {(() => {
            const tname = String(tool?.name || "").toLowerCase();
            const isDiffTool =
              tname === "write" || tname === "edit" || tname === "read";
            if (isDiffTool) {
              return (
                <>
                  {loading && (
                    <div className="text-text-muted mt-1 text-xs">Loading…</div>
                  )}
                  {!loading &&
                    (resultHtml ? (
                      // resultHtml is trusted server-generated content (tool output
                      // rendered as HTML by the server-side transcript parser), not
                      // user input — no sanitization needed.
                      <div
                        className="lazy-body max-h-96 overflow-y-auto"
                        dangerouslySetInnerHTML={{ __html: resultHtml }}
                      />
                    ) : null)}
                </>
              );
            }
            return (
              <>
                <pre className="mt-1 text-xs whitespace-pre-wrap">
                  {input != null ? prettyJson(input) : ""}
                </pre>
                {loading && (
                  <div className="text-text-muted mt-1 text-xs">Loading…</div>
                )}
                {!loading &&
                  (resultHtml ? (
                    <div
                      className="lazy-body max-h-96 overflow-y-auto"
                      dangerouslySetInnerHTML={{ __html: resultHtml }}
                    />
                  ) : result ? (
                    (() => {
                      const pretty = tryPrettyJson(result);
                      return (
                        <pre
                          className={
                            (pretty ? "json " : "") +
                            "mt-1 text-xs whitespace-pre-wrap"
                          }
                        >
                          {pretty ?? String(result)}
                        </pre>
                      );
                    })()
                  ) : null)}
              </>
            );
          })()}
        </>
      )}
    </details>
  );
}

/** A lazy fold for an entry's extracted <think> reasoning. Collapsed by
 *  default; its <pre> body mounts only on first open and, when the thinking
 *  content wasn't shipped in the initial payload, is fetched on demand. */
function ThinkingFold({
  thinking,
  sessionName,
  entryId,
}: {
  thinking?: string;
  sessionName?: string;
  entryId?: number;
}) {
  const [content, setContent] = useState<string | undefined>(thinking);
  const canFetch = !!(entryId !== undefined && sessionName);
  const fetchThinking = useCallback(async () => {
    if (entryId === undefined || !sessionName) return;
    const r = await fetch(
      `/my/api/session/thinking?name=${encodeURIComponent(sessionName)}&index=${entryId}`
    );
    const d = await r.json();
    if (d?.success) setContent(d.thinking);
  }, [entryId, sessionName]);
  const { loaded, loading, fetched, setFetched, onToggle, refetch } =
    useLazyFold(thinking !== undefined, canFetch, fetchThinking);
  // Keep content in sync if the thinking prop arrives/changes after mount.
  useEffect(() => {
    if (thinking !== undefined) {
      setContent(thinking);
      setFetched(true);
    }
  }, [thinking]);
  return (
    <details
      className="border-border mt-1 rounded-sm border p-2 pl-4"
      data-entry-id={entryId}
      onToggle={onToggle}
    >
      <summary>CLICK TO SEE thinking</summary>
      {loaded && (
        <>
          {fetched && entryId !== undefined && sessionName && (
            <button
              type="button"
              onClick={refetch}
              disabled={loading}
              className="text-text-muted border-border mt-1 cursor-pointer rounded-sm border px-2 py-0.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? "Updating…" : "Update"}
            </button>
          )}
          {loading && (
            <div className="text-text-muted mt-1 text-xs">Loading…</div>
          )}
          {!loading && content !== undefined && (
            <pre className="mt-1 text-xs whitespace-pre-wrap">{content}</pre>
          )}
        </>
      )}
    </details>
  );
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
      {e.html ? (
        <MdContent html={e.html} className="entry-body md-content max-w-none pl-4" />
      ) : e.text ? (
        <div className="entry-body pl-4 whitespace-pre-wrap">{e.text}</div>
      ) : null}

      {showThinking && (
        <ThinkingFold
          thinking={e.thinking}
          sessionName={sessionName}
          entryId={entryId}
        />
      )}

      {Array.isArray(e.tools) &&
        e.tools.map((t, i) => (
          <ToolFold key={i} tool={t} sessionName={sessionName} />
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
}: {
  e: Entry;
  sessionName?: string;
  entryId?: number;
}) {
  return (
    <div className="mb-sm entry" data-role={e.role || ""}>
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
        {label(e)}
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
export const BAR_BAND = 34; // px — reserved layout space, matches the bar's height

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
    });
  if (
    cache.scrollY === scrollY &&
    cache.len === entries.length &&
    cache.entries === entries
  )
    return last;
  cache.scrollY = scrollY;
  // The page (viewport) is the scroll container, so an entry is "fully
  // scrolled past" once its bottom is at/above the viewport top.
  const edge = 0;
  if (!cache.els || cache.entries !== entries || cache.len !== entries.length) {
    cache.els = root.querySelectorAll<HTMLElement>(".entry");
    cache.len = entries.length;
    cache.entries = entries;
  }
  const els = cache.els as NodeListOf<HTMLElement>;
  let candidate = -1;
  for (let i = 0; i < els.length; i++) {
    const el = els.item(i);
    if (!el) continue;
    if ((entries[i]?.role || el.dataset.role) !== "user") continue;
    // offsetTop/offsetHeight avoid forced layout (getBoundingClientRect).
    if (el.offsetTop + el.offsetHeight <= scrollY + edge) candidate = i;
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
  }>(() =>
    initial?.success
      ? {
          success: true,
          online: initial.data?.online !== false,
          status: (initial.data?.status as string | null) || "idle",
          waitingFor: (initial.data?.waitingFor as string | null) || null,
        }
      : { success: false, online: false, status: "idle", waitingFor: null }
  );
  const [chatStatus, setChatStatus] = useState("");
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
  const [sendCount, setSendCount] = useState(0); // tells ChatInput to reset auto-grow height after a clear
  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  // A SIGSTOP'd session is reported as idle by the server; seed the paused
  // flag from that so the resume control survives a page reload.
  const [paused, setPaused] = useState(
    () => !!initial?.success && initial.data?.stopped === true
  );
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
  // The expand panel tracks the chip: it closes when the pinned message
  // changes (chip target moved to another entry) or the chip disappears.
  useEffect(() => {
    if (barOpen !== null && (!bar || bar.index !== barOpen)) setBarOpen(null);
  }, [bar, barOpen]);
  // While "Auto-scroll to bottom" is unchecked the page freezes: no state
  // updates, no status churn — DOM stays put while the user reads history.
  const liveRef = useRef(true);

  const sameMeta = (a: typeof meta, b: typeof meta) =>
    a.success === b.success &&
    a.online === b.online &&
    a.status === b.status &&
    a.waitingFor === b.waitingFor;

  const applyMeta = (d: any) => {
    // Only the session API carries `stopped`; SSE pushes omit it, so leave the
    // paused flag alone when the field is absent.
    if (typeof d.data?.stopped === "boolean") setPaused(d.data.stopped);
    const next: typeof meta = d.success
      ? {
          success: true,
          online: d.data?.online !== false,
          status: (d.data?.status as string | null) || "idle",
          waitingFor: (d.data?.waitingFor as string | null) || null,
        }
      : { success: false, online: false, status: "idle", waitingFor: null };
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
          if (normalizeText(e.text ?? e.html) !== normalizeText(o.text))
            return false;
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
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 1000;
    const connect = () => {
      es = new EventSource(
        "/my/api/session/events?name=" + encodeURIComponent(name)
      );
      es.onmessage = (ev: MessageEvent) => {
        if (!liveRef.current) return;
        retryDelay = 1000;
        try {
          const d = JSON.parse(ev.data);
          if (d.error) {
            setChatStatus("Error: " + d.error);
            setReconnecting(false);
          } else {
            if (d.append === true) {
              const appended = Array.isArray(d.appended)
                ? (d.appended as Entry[])
                : [];
              if (appended.length) {
                const next = mergeAppendedEntries(entriesRef.current, appended);
                // React batches renders: keep the cursor in sync now so a second
                // SSE message in the same tick merges onto this snapshot.
                entriesRef.current = next;
                setEntries(next);
                reconcileOptimistic(next);
              }
            } else if (Array.isArray(d.data?.entries)) {
              const next = d.data.entries as Entry[];
              entriesRef.current = next;
              setEntries(next);
              reconcileOptimistic(next);
            }
            applyMeta(d);
            if (!pendingSendRef.current) setReconnecting(false);
          }
        } catch {}
      };
      es.onerror = () => {
        if (!liveRef.current) return;
        setReconnecting(true);
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          if (retry) clearTimeout(retry);
          const delay =
            Math.min(retryDelay, 30000) + Math.floor(Math.random() * 250);
          retry = setTimeout(connect, delay);
          retryDelay = Math.min(retryDelay * 2, 30000);
        }
      };
    };
    connect();
    return () => {
      const cached = es;
      cached?.close();
      es = null;
      if (retry) clearTimeout(retry);
    };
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
      setBar((b) => updateBar(contentRef.current, entriesRef.current, b));
    };
    const onScroll = () => {
      if (pending) return;
      pending = true;
      raf = scheduleFrame(run);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    if (liveRef.current)
      setBar((b) => updateBar(contentRef.current, entries, b));
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);

  // Keep page content from being hidden behind the fixed bottom bar: measure
  // the bar's rendered height and apply it as bottom padding to the content.
  useEffect(() => {
    const bar = bottomBarRef.current;
    const content = contentRef.current;
    if (!bar || !content) return;
    let raf = 0;
    let lastPb = "";
    const apply = () => {
      if (raf) return;
      raf = scheduleFrame(() => {
        raf = 0;
        const next = `${bar.offsetHeight + 8}px`;
        if (next !== lastPb) {
          lastPb = next;
          content.style.paddingBottom = next;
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
    setBar((b) => updateBar(contentRef.current, entries, b));
  }, [entries]);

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
      window.scrollTo({ top: document.documentElement.scrollHeight });
      return;
    }
  }, [entries]);

  const stateText = reconnecting
    ? "🔄 reconnecting…"
    : !meta.success
      ? "⚠️ unavailable"
      : `${statusEmoji(meta.status || "idle")} ${meta.status || "idle"}${meta.status === "waiting" && meta.waitingFor ? " — " + meta.waitingFor : ""} · ${onlineEmoji(meta.online)} ${meta.online ? "active" : "offline"}`;
  const chatOpen = meta.success && meta.online;

  // A session that becomes busy/waiting again is no longer in the paused state.
  useEffect(() => {
    if (meta.status === "busy" || meta.status === "waiting") setPaused(false);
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
    setOptimistic((prev) => [
      ...prev,
      { localId, text, baseCount, status: "sending" },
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
      window.scrollTo({ top: document.documentElement.scrollHeight });
    } catch {}
    setSending(true);
    try {
      // A paused (SIGSTOP'd) session cannot accept input until it is
      // resumed; resume it automatically so submitting a message works.
      if (paused) {
        setChatStatus("resuming...");
        await resume();
      }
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
        setChatStatus("error: " + (inner?.message || d.error || "failed"));
        setOptimistic((prev) =>
          prev.map((o) =>
            o.localId === localId ? { ...o, status: "failed" } : o
          )
        );
      }
    } catch (e) {
      setChatStatus("error: " + String(e));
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

  const pause = async () => {
    if (pausing) return;
    setPausing(true);
    setChatStatus("pausing...");
    try {
      const r = await fetch("/my/api/session/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const d = await r.json();
      if (d?.success) {
        setPaused(true);
        setChatStatus("paused (frozen)");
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
            });
            if (typeof metaJson.data?.stopped === "boolean")
              setPaused(metaJson.data.stopped);
          }
        } catch {}
      } else {
        setChatStatus("error: " + (d?.error || "failed"));
      }
    } catch (e) {
      setChatStatus("error: " + String(e));
    } finally {
      setPausing(false);
    }
  };

  const resume = async () => {
    if (resuming) return;
    setResuming(true);
    setChatStatus("resuming...");
    try {
      const r = await fetch("/my/api/session/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const d = await r.json();
      if (d?.success) {
        setPaused(false);
        setChatStatus("resumed");
      } else {
        setChatStatus("error: " + (d?.error || "failed"));
      }
    } catch (e) {
      setChatStatus("error: " + String(e));
    } finally {
      setResuming(false);
    }
  };

  const barEntry: Entry | undefined =
    bar && barOpen === bar.index ? entries[bar.index] : undefined;

  return (
    <div ref={contentRef} className="p-3">
      <div className="mb-md flex items-center gap-3">
        <a
          href="/my/sessions"
          className="text-accent-collaboration text-xs hover:underline"
        >
          ← Back to sessions
        </a>
        <h1 className="font-display text-2xl font-semibold">
          {(initial?.data?.name as string | undefined) || name || "Session"}
        </h1>
      </div>
      <div
        id="context-bar"
        role="button"
        tabIndex={bar ? 0 : -1}
        aria-expanded={barOpen === bar?.index}
        aria-label={bar ? `Pinned message: ${bar.teaser}` : "Pinned message"}
        className="bg-surface focus-visible:ring-accent-collaboration sticky top-0 z-10 flex h-8 cursor-pointer items-baseline gap-2 text-sm shadow-md focus-visible:ring-2 focus-visible:outline-none"
        style={{ visibility: bar ? "visible" : "hidden" }}
        onClick={() =>
          setBarOpen((i) =>
            bar && i === bar.index ? null : (bar?.index ?? null)
          )
        }
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setBarOpen((i) =>
              bar && i === bar.index ? null : (bar?.index ?? null)
            );
          }
        }}
      >
        <span className="text-accent-collaboration shrink-0 font-semibold">
          ❯ You
        </span>
        <span className="text-text-muted min-w-0 flex-1 truncate font-normal">
          {bar ? bar.teaser : " "}
        </span>
        {barEntry && (
          <div
            className="border-border bg-surface absolute top-full right-0 left-0 z-30 mt-1 overflow-auto rounded-sm border p-3 shadow-md"
            style={{ maxHeight: "50vh" }}
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="text-text-muted mb-1 text-xs tracking-wide uppercase">
              pinned message
            </div>
            <EntryBody
              e={barEntry}
              sessionName={name}
              entryId={barEntry?.id ?? bar?.index}
            />
          </div>
        )}
      </div>
      {entries.length === 0 && optimistic.length === 0 ? (
        <p className="text-text-muted">Loading session transcript...</p>
      ) : (
        <>
          {entries.map((e, i) => (
            <Entry key={i} e={e} sessionName={name} entryId={e.id ?? i} />
          ))}
          {optimistic.map((o) => (
            <div
              key={o.localId}
              className={
                "mb-sm entry " +
                (o.status === "failed" ? "opacity-100" : "opacity-60")
              }
              data-role="user"
              data-optimistic={o.localId}
            >
              <div className="text-accent-collaboration relative font-semibold">
                ❯ You{" "}
                <span className="text-text-muted ml-2 text-xs">
                  {o.status === "sending"
                    ? "sending…"
                    : o.status === "sent"
                      ? "sent"
                      : "failed"}
                </span>
              </div>
              <div className="entry-body pl-4 whitespace-pre-wrap">
                {o.text}
              </div>
              {o.status === "failed" && (
                <button
                  type="button"
                  className="text-accent-collaboration border-border mt-1 ml-4 cursor-pointer rounded-sm border px-2 py-0.5 text-xs"
                  onClick={() => retryOptimistic(o.localId)}
                >
                  retry
                </button>
              )}
            </div>
          ))}
        </>
      )}
      <div
        ref={bottomBarRef}
        className="bg-surface fixed right-0 bottom-0 left-0 z-20 flex flex-col gap-2 p-2"
        style={{
          paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))",
        }}
        role="region"
        aria-label="Session controls"
      >
        <div
          className="flex items-center gap-1"
          role="toolbar"
          aria-label="Session scroll controls"
        >
          <label className="text-text-muted focus-within:ring-accent-collaboration/25 flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg px-1 text-xs focus-within:ring-2">
            <input
              id="autoscroll"
              ref={autoscrollRef}
              type="checkbox"
              defaultChecked
              onChange={() => {
                const sc = autoscrollRef.current;
                liveRef.current = !sc || sc.checked;
                if (liveRef.current) catchUp();
              }}
            />
            Auto-scroll to bottom
          </label>
          <button
            type="button"
            id="scroll-top"
            aria-label="Scroll to top"
            className="text-text-muted border-border hover:bg-border/30 focus-visible:ring-accent-collaboration min-h-11 cursor-pointer rounded-lg border px-3 text-xs focus-visible:ring-2 focus-visible:outline-none"
            onClick={() => window.scrollTo({ top: 0 })}
          >
            ↑ Top
          </button>
          <button
            type="button"
            id="scroll-bottom"
            aria-label="Scroll to bottom"
            className="text-text-muted border-border hover:bg-border/30 focus-visible:ring-accent-collaboration min-h-11 cursor-pointer rounded-lg border px-3 text-xs focus-visible:ring-2 focus-visible:outline-none"
            onClick={() =>
              window.scrollTo({ top: document.documentElement.scrollHeight })
            }
          >
            ↓ Bottom
          </button>
          <span
            id="session-state"
            role="status"
            aria-live="polite"
            className="text-text-muted ml-auto text-xs whitespace-nowrap"
          >
            {stateText}
          </span>
        </div>
        <ChatInput
          chatOpen={chatOpen}
          chatRef={chatRef}
          chatStatus={chatStatus}
          sending={sending}
          busy={meta.status === "busy"}
          uploadedImage={uploadedImage}
          onImageChange={setUploadedImage}
          onSend={send}
          onPause={pause}
          paused={paused}
          onResume={resume}
          pausePending={pausing || resuming}
          resetSignal={sendCount}
        />
      </div>
    </div>
  );
}

// Hydration is performed automatically by the build shim (see tools/build-client.ts).
