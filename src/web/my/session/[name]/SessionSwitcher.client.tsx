import React, { useEffect, useRef, useState } from "react";
import { SESSION_PEERS_TTL_MS } from "../../../../config/constants";
import { recognizePoSession } from "../../../../lib/po-session";
import { navigateTo } from "../../../../lib/web/app-shell";
import IconLink from "../../../../lib/ui/atoms/IconLink";
import { ChatPlusIcon } from "../../../../lib/web/icons";
import Avatar from "./Avatar.client";
import {
  canStop,
  displayName,
  filterSessions,
  formatAgo,
  isCurrent,
  PO_STRIPE,
  middleTruncate,
  needsYou,
  needsYouCount,
  sessionHref,
  sessionKey,
  sessionLabel,
  statusDetail,
  statusReason,
  statusWord,
  stopTarget,
  useMediaQuery,
  type CurrentRef,
  type LoadState,
  type ProjectSession,
  type SwitcherTab,
} from "./project-sessions";

/**
 * Where focus goes on close: the element focused at open time when it is a
 * real, still-mounted control; otherwise (pointer open in Safari leaves
 * <body> focused, or Alt+K from <body>) the opener, then a visible trigger.
 */
function focusReturnTarget(
  previous: HTMLElement | null,
  opener: HTMLElement | null | undefined,
): HTMLElement | null {
  const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
    !!el && el !== document.body && el.isConnected;
  if (usable(previous)) return previous;
  if (usable(opener)) return opener;
  const fallbacks = Array.from(
    document.querySelectorAll<HTMLElement>("[data-switcher-open]"),
  );
  // Prefer a trigger that is actually rendered (the strip hides while typing
  // on touch); fall back to the first one in tests/no-layout.
  const shown = fallbacks.find((el) => el.getClientRects().length > 0);
  return shown ?? fallbacks[0] ?? null;
}

// Roving tabs set tabIndex=-1 on the inactive tab: it must never be the
// trap's first/last element, or native Shift+Tab skips it and escapes.
const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/**
 * Alt+←/→ inside the open switcher: move focus to the previous/next card in
 * rendered order, wrapping at both ends. From outside the cards (tabs, search)
 * → lands on the first card and ← on the last. Enter then opens it natively.
 */
function focusAdjacentCard(dialog: HTMLElement, step: 1 | -1): HTMLElement | null {
  // The visible selection owns the position once one exists: a programmatic
  // focus() is not :focus-visible in Chrome, but the ring must still move.
  const selected = dialog.querySelector<HTMLElement>("[data-session-card][data-card-selected]");
  const cards = Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]"));
  if (cards.length === 0) return null;
  // From a card's Stop button, step relative to that card.
  const active = document.activeElement as HTMLElement | null;
  const from =
    selected ?? active?.closest("[data-card-wrap]")?.querySelector<HTMLElement>("[data-session-card]") ?? active;
  const at = from ? cards.indexOf(from) : -1;
  const next = at < 0 ? (step > 0 ? 0 : cards.length - 1) : (at + step + cards.length) % cards.length;
  cards[next]!.focus();
  cards[next]!.scrollIntoView?.({ block: "nearest" });
  return cards[next]!;
}

/** Card name budgets, measured: a 2-column sheet card at 390px fits ~15
 *  semibold chars (~143px); a 3-column dialog card fits 22. */
export const CARD_NAME_MAX = 22;

/**
 * Card border + fill. Border: current (2px teal) > waiting (orange) > PO
 * (deliberately weak 1px accent-po/40) > neutral. Fill: current (teal-soft) >
 * PO (po-soft) > surface. PO identity lives in the violet avatar, stripe and
 * chip (every state), never in a strong border.
 */
export function cardLook({ current, waiting, po }: { current: boolean; waiting: boolean; po: boolean }): string {
  if (current) return "border-2 border-accent-collaboration bg-teal-soft";
  if (po) return (waiting ? "border border-orange" : "border border-accent-po/40") + " bg-po-soft hover:bg-po-soft/70";
  const border = waiting ? "border border-orange" : "border border-border";
  return border + " bg-surface hover:bg-border/20";
}

/** How long a stopped card stays hidden: past the server's peers cache. */
export const STOP_HIDE_MS = SESSION_PEERS_TTL_MS + 3_000;
export const CARD_NAME_MAX_SHEET = 15;

/** Last path segments for the title line ("…/git/use-code-cli"). */
function pathTail(path: string | null | undefined, segments = 2): string {
  const parts = String(path || "").split("/").filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length <= segments) return "/" + parts.join("/");
  return "…/" + parts.slice(-segments).join("/");
}

export function SessionCard({
  s,
  current,
  now,
  nameMax = CARD_NAME_MAX,
  selected = false,
  cardKey = sessionKey(s),
  onStop,
  stopping = false,
  onClose,
  po = false,
}: {
  s: ProjectSession;
  current: boolean;
  now: number | null;
  /** This session is the project's PO (resolved once per list by recognizePoSession). */
  po?: boolean;
  /** Visible name budget for this layout (sheet vs dialog). */
  nameMax?: number;
  /** Keyboard selection (Alt+←/→): ringed regardless of :focus-visible. */
  selected?: boolean;
  /** Selection identity; must match the key the switcher compares against. */
  cardKey?: string;
  /** Stop this session (never offered on the current one). */
  onStop?: (s: ProjectSession) => void;
  /** A stop request for this card is in flight. */
  stopping?: boolean;
  /** Close the switcher overlay after a card click navigates (or is a no-op
   *  on the current page). A click that ends a text selection keeps it open:
   *  closing would throw the selection away. */
  onClose?: () => void;
}) {
  const waiting = needsYou(s);
  const name = displayName(s);
  const prompt = String(s.lastPrompt || "").trim();
  const ago = formatAgo(s.updatedAt, now);
  const reason = statusReason(s, now);
  const showStop = !current && !!onStop && canStop(s);
  const look = cardLook({ current, waiting, po });
  // The link covers the whole card; Stop is its sibling (a button inside <a>
  // is invalid nested-interactive HTML), laid over the reserved bottom padding
  // and after the link in DOM order, so Tab reaches it right after the card.
  return (
    <div className="relative h-full" data-card-wrap="">
      <a
        // do not add href to avoid seletion not working.
        draggable={false}
        onClick={(e) => {
          // A plain click navigates, and any left press over an anchor does. But
          // a click that ends a text selection (mouseup after dragging over the
          // card text) must not navigate: it would throw the selection away.
          // Modified clicks stay normal links (open in a tab).
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          if (window.getSelection()?.toString()) {
            e.preventDefault();
            return;
          }
          // Clicking the page already shown is a no-op switch: no navigation,
          // just close (the same courtesy the current chip in the strip pays).
          if (current) {
            onClose?.();
            return;
          }
          // In place through the app shell when it is mounted (else a normal
          // page load), landing the new transcript at the bottom - the same
          // navigation the strip chips and the Alt+digit shortcuts use. The
          // overlay is dismissed with the same click that switches.
          navigateTo(sessionHref(s), { restoreToBottom: true });
          onClose?.();
        }}
        aria-current={current ? "page" : undefined}
        aria-label={sessionLabel(s, current, now, po)}
        data-session-card={cardKey}
        data-card-selected={selected ? "" : undefined}
        className={
          "flex h-full flex-col gap-1.5 rounded-lg p-3 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
          (showStop ? "pb-12 " : "") +
          (selected ? "ring-2 ring-accent-collaboration " : "") +
          (po ? PO_STRIPE + " " : "") +
          look
        }
      >
        <div className="flex items-center gap-2">
          <Avatar hero={s.hero} status={s.status} current={current} po={po} size="lg" />
          {po && (
            // Visual cue only: the link's aria-label already says "Product Owner".
            <span
              aria-hidden="true"
              title="Product Owner"
              data-po-chip=""
              className="shrink-0 rounded-sm bg-accent-po px-1.5 py-0.5 font-code text-[10px] font-semibold leading-none tracking-wider text-surface uppercase"
            >
              PO
            </span>
          )}
          {s.launchedBy === "pty" && (
            // Terminal-backed session. aria-hidden: sessionLabel() speaks
            // "(launched from a terminal)"; shrink-0: the name truncates first.
            <span
              aria-hidden="true"
              data-launched-by="pty"
              className="shrink-0 rounded-sm border border-dashed border-text-muted/60 bg-border/20 px-1 py-px font-code text-[10px] font-semibold leading-none text-text-muted"
            >
              ⌨
            </span>
          )}
          {/* On overflow only the least important part - the short "ago" - may
              shrink; "Current" always stays whole. */}
          <span className={"ml-auto font-code text-xs text-text-muted" + (current ? "" : " min-w-0 truncate")}>
            {current ? <span className="font-semibold text-text-primary">Current</span> : ago}
          </span>
        </div>
        <span className="truncate font-semibold text-text-primary" title={name}>
          {/* Middle-truncated so the distinguishing suffix survives. */}
          {middleTruncate(name, nameMax)}
        </span>
        <span
          className={"truncate font-code text-xs " + (waiting ? "text-orange" : "text-text-muted")}
          title={statusDetail(s, now)}
        >
          {`${s.hero || "no hero"} · ${statusWord(s)}`}
        </span>
        {waiting && reason && (
          // Own line so the reason is not clipped in the 2-column sheet;
          // the full text stays in title and the link's aria-label.
          <span
            data-waiting-reason=""
            className="line-clamp-2 font-code text-xs wrap-break-word text-orange"
            title={statusDetail(s, now)}
          >
            {reason}
          </span>
        )}
        <span className="line-clamp-2 text-xs wrap-break-word text-text-muted" title={prompt || undefined}>
          {prompt || <em>No prompt yet</em>}
        </span>
      </a>
      {showStop && (
        // Same classes as the sessions page Stop button: the two look identical.
        <button
          type="button"
          data-card-stop=""
          className="absolute right-3 bottom-3 shrink-0 cursor-pointer rounded-sm border border-border bg-surface px-3 py-1 text-text-primary hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
          onClick={(e) => {
            // Not inside the link, but never let a click reach card navigation.
            e.preventDefault();
            e.stopPropagation();
            onStop!(s);
          }}
          disabled={stopping}
          aria-label={"Stop session " + name}
          aria-busy={stopping}
        >
          {stopping ? "Stopping…" : "Stop"}
        </button>
      )}
    </div>
  );
}

/**
 * "Switch session" — one component, two presentations: a bottom sheet below
 * 1024px and a centred dialog above it. Modal: focus trap, Esc,
 * backdrop, body scroll lock, focus returns to the opener on close.
 */
export default function SessionSwitcher({
  open,
  onClose,
  openerRef,
  list,
  cur,
  state,
  now,
  cwd,
  projectPo,
}: {
  open: boolean;
  onClose: () => void;
  list: ProjectSession[];
  cur: CurrentRef;
  state: LoadState;
  now: number | null;
  cwd?: string | null;
  /** The project's PO session name (`use-code-cli project` → `po`). */
  projectPo?: string | null;
  /** The trigger that opened the dialog (focus-return fallback). */
  openerRef?: React.RefObject<HTMLElement | null>;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<SwitcherTab>("all");
  const [query, setQuery] = useState("");
  // The visibly selected card (Alt+←/→). Focus alone is invisible here:
  // programmatic focus() is not :focus-visible in Chrome.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabAllRef = useRef<HTMLButtonElement>(null);
  const tabNeedsRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const desktopRef = useRef(desktop);
  desktopRef.current = desktop;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Stop, as on the sessions page: one request at a time, and a successful
  // stop drops the card locally. `list` is a prop fed by peers the server
  // caches for SESSION_PEERS_TTL_MS, so the hide outlives that cache; if the
  // stop did not land, the session is still listed then and its card returns.
  const [stopping, setStopping] = useState<string | null>(null);
  const [stopped, setStopped] = useState<ReadonlySet<string>>(() => new Set());
  const stopTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** Ends the panel's active selection-drag hold, if any. */
  const panelHoldRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopTimers.current.forEach(clearTimeout), []);
  // A hold outlives its press only until release; if the dialog unmounts
  // mid-drag (Escape), its window listeners must not stay behind.
  useEffect(() => () => panelHoldRef.current?.(), []);

  const stopSession = async (s: ProjectSession) => {
    const name = stopTarget(s);
    if (!name || stopping) return;
    setStopping(name);
    try {
      const r = await fetch("/my/api/session/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.success !== false) {
        // Keep focus inside the modal when the focused Stop button unmounts.
        const dialog = dialogRef.current;
        const fallback = Array.from(
          dialog?.querySelectorAll<HTMLElement>("[data-session-card]") ?? [],
        ).find((card) => card.getAttribute("data-session-card") !== name);
        setStopped((prev) => new Set(prev).add(name));
        stopTimers.current.push(
          setTimeout(() => {
            setStopped((prev) => {
              const next = new Set(prev);
              next.delete(name);
              return next;
            });
          }, STOP_HIDE_MS),
        );
        const active = document.activeElement;
        if (dialog && (!dialog.contains(active) || active?.closest("[data-card-stop]"))) {
          (fallback ?? searchRef.current)?.focus();
        }
      }
    } catch {
      // ignore; the next peers refresh reflects the real state
    } finally {
      setStopping(null);
    }
  };

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedKey(null);
    const previous =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const body = document.body;
    const prevOverflow = body.style.overflow;
    body.style.overflow = "hidden";
    // Desktop lands on search; mobile lands on the tabs so the soft keyboard
    // does not pop.
    const focusTimer = window.setTimeout(() => {
      if (desktopRef.current) searchRef.current?.focus();
      else (tabRef.current === "needs" ? tabNeedsRef : tabAllRef).current?.focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      // The overlay owns Alt+←/→ while open (the page-level switch shortcuts stand down), even
      // from the search field: its word-jump is given up for card selection.
      const altArrowOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
      if (altArrowOnly && (event.code === "ArrowLeft" || event.code === "ArrowRight")) {
        const dialog = dialogRef.current;
        if (!dialog) return;
        event.preventDefault();
        const card = focusAdjacentCard(dialog, event.code === "ArrowRight" ? 1 : -1);
        setSelectedKey(card?.getAttribute("data-session-card") ?? null);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
      body.style.overflow = prevOverflow;
      focusReturnTarget(previous, openerRef?.current)?.focus();
    };
  }, [open]);

  if (!open) return null;

  // Stopped cards leave every count and the grid until the peers catch up.
  const shown = stopped.size ? list.filter((s) => !stopped.has(stopTarget(s))) : list;
  const needs = needsYouCount(shown);
  const rows = filterSessions(shown, tab, query);
  // One PO per project, resolved over the full list (a tab or search filter
  // must never move the marker to a different session).
  const poSession = recognizePoSession(shown, projectPo);
  const q = query.trim();
  // A filter change re-renders a different card set: drop the stale ring.
  const selectTab = (next: SwitcherTab) => {
    setTab(next);
    setSelectedKey(null);
    (next === "needs" ? tabNeedsRef : tabAllRef).current?.focus();
  };
  const search = (value: string) => {
    setQuery(value);
    setSelectedKey(null);
  };
  // Desktop header controls share ONE look: a 44px bordered surface box,
  // rounded-lg, muted text that turns primary on a bg-shell fill. The tabs
  // are that box split in two (the selected half filled); Create session and
  // Esc are the same box, square.
  const ctrlBox = "h-11 rounded-lg border border-border bg-surface";
  const ctrlButton =
    ctrlBox +
    " inline-flex shrink-0 cursor-pointer items-center justify-center text-text-muted transition-colors hover:bg-shell hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";
  const tabClass = (on: boolean) =>
    desktop
      ? "h-full cursor-pointer rounded-md px-3 text-sm font-semibold transition-colors focus-visible:ring-1 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
        (on ? "bg-shell text-text-primary" : "text-text-muted hover:text-text-primary")
      : // Sheet: softer 1px focus ring (the sheet focuses a tab on open); the
        // selected tab gets a border ring so it separates from bg-shell in
        // dark mode, where surface vs. shell alone is too subtle.
        "min-h-10 cursor-pointer rounded-md px-3 text-sm font-semibold focus-visible:ring-1 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
        (on ? "bg-surface text-text-primary shadow-sm ring-1 ring-border" : "text-text-muted");
  const tail = pathTail(cwd);

  const container = desktop
    ? "fixed top-16 left-1/2 z-50 flex max-h-[calc(100dvh-8rem)] w-[min(720px,calc(100vw-2rem))] -translate-x-1/2 flex-col rounded-lg border border-border bg-surface text-text-primary shadow-md"
    : "fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-[20px] border-t border-border bg-surface text-text-primary shadow-md";

  const tabs = (
    <div
      role="tablist"
      aria-label="Filter sessions"
      className={desktop ? `flex gap-0.5 p-1 ${ctrlBox}` : "grid grid-cols-2 rounded-lg bg-shell p-1"}
      onKeyDown={(e) => {
        // Modified arrows are card selection (Alt+←/→), not tab switching.
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          selectTab(tab === "all" ? "needs" : "all");
        }
      }}
    >
      <button
        ref={tabAllRef}
        type="button"
        role="tab"
        id="session-switcher-tab-all"
        aria-selected={tab === "all"}
        aria-controls="session-switcher-panel"
        tabIndex={tab === "all" ? 0 : -1}
        className={tabClass(tab === "all")}
        onClick={() => selectTab("all")}
      >
        All <span className="font-code text-xs text-text-muted">{shown.length}</span>
      </button>
      <button
        ref={tabNeedsRef}
        type="button"
        role="tab"
        id="session-switcher-tab-needs"
        aria-selected={tab === "needs"}
        aria-controls="session-switcher-panel"
        tabIndex={tab === "needs" ? 0 : -1}
        className={tabClass(tab === "needs")}
        onClick={() => selectTab("needs")}
      >
        Needs you
        {needs > 0 && (
          <span className="ml-1 rounded-full bg-orange px-1.5 font-code text-xs text-surface">{needs}</span>
        )}
      </button>
    </div>
  );

  // Create a session in this project: the same atom, icon and label as the
  // Sessions and Project pages' "Create session" link.
  const newSessionHref = cwd ? `/my/sessions/new?project=${encodeURIComponent(cwd)}` : "/my/sessions/new";
  const newSession = desktop ? (
    <a href={newSessionHref} title="Create session" aria-label="Create session" className={`${ctrlButton} w-11`}>
      <ChatPlusIcon />
    </a>
  ) : (
    <IconLink href={newSessionHref} label="Create session" icon={<ChatPlusIcon />} />
  );

  const closeButton = (
    <button
      type="button"
      onClick={onClose}
      aria-label="Close"
      className={
        desktop
          ? `${ctrlButton} min-w-11 px-2`
          : "min-h-11 cursor-pointer rounded-lg px-3 text-sm text-accent-collaboration hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none"
      }
    >
      {desktop ? (
        // Same box as Create session; the label names the key that closes it.
        <kbd className="font-code text-xs leading-none">Esc</kbd>
      ) : (
        "Close"
      )}
    </button>
  );

  let body: React.ReactNode;
  if (state === "loading") {
    body = <p className="py-2 text-sm text-text-muted">Loading sessions…</p>;
  } else if (rows.length === 0) {
    body = (
      <p className="py-2 text-sm text-text-muted" data-switcher-empty="">
        {q
          ? `No sessions match “${q}”.`
          : tab === "needs"
            ? "Nothing needs you right now."
            : "No sessions in this project."}
      </p>
    );
  } else {
    body = (
      <ul role="list" className={desktop ? "grid grid-cols-3 gap-3" : "grid grid-cols-2 gap-2"}>
        {rows.map((s, i) => {
          const key = sessionKey(s, i);
          return (
            <li key={key}>
              <SessionCard
                s={s}
                current={isCurrent(s, cur)}
                now={now}
                // The PO was resolved against the full list, not the filtered rows.
                po={s === poSession}
                nameMax={desktop ? CARD_NAME_MAX : CARD_NAME_MAX_SHEET}
                selected={key === selectedKey}
                cardKey={key}
                onStop={stopSession}
                stopping={stopping !== null && stopping === stopTarget(s)}
                onClose={onCloseRef.current}
              />
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <>
      <div
        aria-hidden="true"
        data-switcher-backdrop=""
        className="fixed inset-0 z-40 bg-black/40"
        onMouseDown={onClose}
      />
      <div
        ref={dialogRef}
        id="session-switcher"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-switcher-title"
        data-variant={desktop ? "dialog" : "sheet"}
        className={container}
        style={desktop ? undefined : { paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
      >
        {desktop ? (
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            <h2 id="session-switcher-title" className="font-display text-lg font-semibold">
              Switch session
            </h2>
            <span className="min-w-0 truncate font-code text-xs text-text-muted" title={cwd || undefined}>
              {tail ? `${tail} · ${shown.length}` : shown.length}
            </span>
            {/* One 44px row: filter tabs, then the actions (Create session, Esc). */}
            <div className="ml-auto flex items-center gap-2">
              {tabs}
              {newSession}
              {closeButton}
            </div>
          </div>
        ) : (
          <>
            <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-border" aria-hidden="true" />
            <div className="flex items-center gap-2 px-4 pt-2 pb-1">
              <div className="min-w-0 flex-1">
                <h2 id="session-switcher-title" className="font-display text-lg font-semibold">
                  Switch session
                </h2>
                <p className="truncate font-code text-xs text-text-muted" title={cwd || undefined}>
                  {(tail ? `${tail} · ` : "") + `${shown.length} session${shown.length === 1 ? "" : "s"}`}
                </p>
              </div>
              {newSession}
              {closeButton}
            </div>
          </>
        )}
        <div className={"flex flex-col gap-2 " + (desktop ? "p-4 pb-2" : "px-4 pb-2")}>
          {!desktop && tabs}
          <label className="relative block">
            <span className="sr-only">Search sessions</span>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-muted"
            >
              {/* A text glyph (⌕) inherits the body size and reads tiny next to
                  the 44px input; a 16px SVG keeps the magnifier in proportion. */}
              <svg
                className="h-4 w-4"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5 L14 14" />
              </svg>
            </span>
            <input
              ref={searchRef}
              type="search"
              // Uncontrolled (repo convention): the dialog unmounts on close,
              // so each open starts with an empty field and query state.
              defaultValue=""
              onInput={(e) => search(e.currentTarget.value)}
              placeholder="Search name, hero, branch, prompt"
              className="min-h-11 w-full rounded-lg border border-border bg-surface pr-3 pl-9 text-sm text-text-primary placeholder:text-text-muted focus:border-accent-collaboration focus:ring-2 focus:ring-accent-collaboration/25 focus:outline-none"
            />
          </label>
        </div>
        <div
          id="session-switcher-panel"
          role="tabpanel"
          aria-labelledby={tab === "needs" ? "session-switcher-tab-needs" : "session-switcher-tab-all"}
          // Dragging past the edge to select text makes the browser auto-scroll
          // this container (its scroll anchor chases the selection), pulling
          // the list away under the pointer. A left press on the list holds the
          // scroll position until release; the scrollbar and non-left presses
          // are left alone, and wheel, touch and keyboard scrolling still work
          // during the hold (only the auto-scroll lands on a held position).
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            const panel = e.currentTarget;
            // A press on the scrollbar (or the padding around the rows) targets
            // the panel itself: a hold there would lock scrollTop while the
            // thumb is dragged.
            if (e.target === panel) return;
            // One hold at a time: a press before the previous release ends it.
            panelHoldRef.current?.();
            const held = panel.scrollTop;
            const hold = () => {
              if (panel.scrollTop !== held) panel.scrollTop = held;
            };
            const release = () => {
              panel.removeEventListener("scroll", hold);
              window.removeEventListener("mouseup", release);
              window.removeEventListener("blur", release);
              panelHoldRef.current = null;
            };
            panelHoldRef.current = release;
            window.addEventListener("mouseup", release);
            window.addEventListener("blur", release);
            panel.addEventListener("scroll", hold);
          }}
          className={"min-h-0 flex-1 overflow-y-auto overscroll-contain " + (desktop ? "px-4 pt-2 pb-4" : "px-4 pb-6")}
        >
          {body}
        </div>
        {desktop && (
          <p className="border-t border-border px-4 py-2 font-code text-xs text-text-muted">
            Alt{" "}
            <kbd className="inline-flex items-center justify-center rounded-sm border border-border bg-surface px-0.5 font-code text-[10px] leading-none text-text-muted">⌥</kbd>+←/→ select · Enter open · Tab move · Esc close
          </p>
        )}
      </div>
    </>
  );
}
