import React, { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar.client";
import {
  displayName,
  filterSessions,
  formatAgo,
  isCurrent,
  middleTruncate,
  needsYou,
  needsYouCount,
  sessionHref,
  sessionKey,
  sessionLabel,
  statusDetail,
  statusWord,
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
    document.querySelectorAll<HTMLElement>("[data-switcher-switch], [data-switcher-open]"),
  );
  // Prefer a trigger that is actually rendered (the desktop Switch button is
  // display:none below lg); fall back to the first one in tests/no-layout.
  const shown = fallbacks.find((el) => el.getClientRects().length > 0);
  return shown ?? fallbacks[0] ?? null;
}

// Roving tabs set tabIndex=-1 on the inactive tab: it must never be the
// trap's first/last element, or native Shift+Tab skips it and escapes.
const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/**
 * Ctrl+←/→ inside the open switcher: move focus to the previous/next card in
 * rendered order, wrapping at both ends. From outside the cards (tabs, search)
 * → lands on the first card and ← on the last. Enter then opens it natively.
 */
function focusAdjacentCard(dialog: HTMLElement, step: 1 | -1): HTMLElement | null {
  // The visible selection owns the position once one exists: a programmatic
  // focus() is not :focus-visible in Chrome, but the ring must still move.
  const selected = dialog.querySelector<HTMLElement>("[data-session-card][data-card-selected]");
  const cards = Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]"));
  if (cards.length === 0) return null;
  const from = selected ?? (document.activeElement as HTMLElement);
  const at = cards.indexOf(from);
  const next = at < 0 ? (step > 0 ? 0 : cards.length - 1) : (at + step + cards.length) % cards.length;
  cards[next]!.focus();
  cards[next]!.scrollIntoView?.({ block: "nearest" });
  return cards[next]!;
}

/** Card name budgets, measured: a 2-column sheet card at 390px fits ~15
 *  semibold chars (~143px); a 3-column dialog card fits 22. */
export const CARD_NAME_MAX = 22;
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
}: {
  s: ProjectSession;
  current: boolean;
  now: number | null;
  /** Visible name budget for this layout (sheet vs dialog). */
  nameMax?: number;
  /** Keyboard selection (Ctrl+←/→): ringed regardless of :focus-visible. */
  selected?: boolean;
  /** Selection identity; must match the key the switcher compares against. */
  cardKey?: string;
}) {
  const waiting = needsYou(s);
  const name = displayName(s);
  const prompt = String(s.lastPrompt || "").trim();
  const ago = formatAgo(s.updatedAt, now);
  const reason = String(s.waitingFor || "").replace(/\s+/g, " ").trim();
  const look = current
    ? "border-2 border-accent-collaboration bg-teal-soft"
    : (waiting ? "border border-orange" : "border border-border") + " bg-surface hover:bg-border/20";
  return (
    <a
      href={sessionHref(s)}
      aria-current={current ? "page" : undefined}
      aria-label={sessionLabel(s, current, now)}
      data-session-card={cardKey}
      data-card-selected={selected ? "" : undefined}
      className={
        "flex h-full flex-col gap-1.5 rounded-lg p-3 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
        (selected ? "ring-2 ring-accent-collaboration " : "") +
        look
      }
    >
      <div className="flex items-center gap-2">
        <Avatar hero={s.hero} status={s.status} current={current} size="lg" />
        <span className="ml-auto font-code text-xs text-text-muted">
          {current ? <span className="font-semibold text-text-primary">Current</span> : ago}
        </span>
      </div>
      <span className="truncate font-semibold text-text-primary" title={name}>
        {/* Middle-truncated so the distinguishing suffix survives. */}
        {middleTruncate(name, nameMax)}
      </span>
      <span
        className={"truncate font-code text-xs " + (waiting ? "text-orange" : "text-text-muted")}
        title={statusDetail(s)}
      >
        {`${s.hero || "no hero"} · ${statusWord(s)}`}
      </span>
      {waiting && reason && (
        // Own line so the reason is not clipped in the 2-column sheet;
        // the full text stays in title and the link's aria-label.
        <span
          data-waiting-reason=""
          className="line-clamp-2 font-code text-xs break-words text-orange"
          title={statusDetail(s)}
        >
          {reason}
        </span>
      )}
      <span className="line-clamp-2 text-xs break-words text-text-muted" title={prompt || undefined}>
        {prompt || <em>No prompt yet</em>}
      </span>
    </a>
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
}: {
  open: boolean;
  onClose: () => void;
  list: ProjectSession[];
  cur: CurrentRef;
  state: LoadState;
  now: number | null;
  cwd?: string | null;
  /** The trigger that opened the dialog (focus-return fallback). */
  openerRef?: React.RefObject<HTMLElement | null>;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<SwitcherTab>("all");
  const [query, setQuery] = useState("");
  // The visibly selected card (Ctrl+←/→). Focus alone is invisible here:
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
      // The overlay owns Ctrl+←/→ while open (SwitcherNav stands down), even
      // from the search field: its word-jump is given up for card selection.
      const ctrlOnly = event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
      if (ctrlOnly && (event.code === "ArrowLeft" || event.code === "ArrowRight")) {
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

  const needs = needsYouCount(list);
  const rows = filterSessions(list, tab, query);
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
  const tabClass = (on: boolean) =>
    // Softer 1px focus ring on the tabs (the sheet focuses a tab on open);
    // the selected tab gets a border ring so it separates from bg-shell in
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
      className={desktop ? "flex rounded-lg bg-shell p-1" : "grid grid-cols-2 rounded-lg bg-shell p-1"}
      onKeyDown={(e) => {
        // Modified arrows are card selection (Ctrl+←/→), not tab switching.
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
        All <span className="font-code text-xs text-text-muted">{list.length}</span>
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

  const closeButton = (
    <button
      type="button"
      onClick={onClose}
      aria-label="Close"
      className={
        "cursor-pointer rounded-lg hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
        (desktop ? "px-2 py-1 font-code text-xs text-text-muted" : "min-h-11 px-3 text-sm text-accent-collaboration")
      }
    >
      {desktop ? "Esc" : "Close"}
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
                nameMax={desktop ? CARD_NAME_MAX : CARD_NAME_MAX_SHEET}
                selected={key === selectedKey}
                cardKey={key}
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
              {tail ? `${tail} · ${list.length}` : list.length}
            </span>
            <div className="ml-auto">{tabs}</div>
            {closeButton}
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
                  {(tail ? `${tail} · ` : "") + `${list.length} session${list.length === 1 ? "" : "s"}`}
                </p>
              </div>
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
              ⌕
            </span>
            <input
              ref={searchRef}
              type="search"
              // Uncontrolled (repo convention): the dialog unmounts on close,
              // so each open starts with an empty field and query state.
              defaultValue=""
              onInput={(e) => search(e.currentTarget.value)}
              placeholder="Search name, hero, branch, prompt"
              className="min-h-11 w-full rounded-lg border border-border bg-surface pr-3 pl-8 text-sm text-text-primary placeholder:text-text-muted focus:border-accent-collaboration focus:ring-2 focus:ring-accent-collaboration/25 focus:outline-none"
            />
          </label>
        </div>
        <div
          id="session-switcher-panel"
          role="tabpanel"
          aria-labelledby={tab === "needs" ? "session-switcher-tab-needs" : "session-switcher-tab-all"}
          className={"min-h-0 flex-1 overflow-y-auto overscroll-contain " + (desktop ? "px-4 pt-2 pb-4" : "px-4 pb-6")}
        >
          {body}
        </div>
        {desktop && (
          <p className="border-t border-border px-4 py-2 font-code text-xs text-text-muted">
            Ctrl+←/→ select · Enter open · Tab move · Esc close
          </p>
        )}
      </div>
    </>
  );
}
