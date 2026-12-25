import React, { useEffect, useRef, useState } from "react";
import { recognizePoSession } from "../../../../lib/po-session";
import Avatar from "./Avatar.client";
import { TerminalIcon } from "../../../../lib/web/icons";
import {
  displayName,
  hasOthers,
  indexOfCurrent,
  isCurrent,
  isSameSession,
  needsOwnTerminal,
  NO_TERMINAL_TITLE,
  openTerminalHref,
  placeholderCount,
  sessionHref,
  sessionKey,
  sessionLabel,
  statusDetail,
  type CurrentRef,
  type LoadState,
  type ProjectSession,
} from "./project-sessions";
import { needsYou } from "../../../../lib/waiting-text";
import { middleTruncate } from "../../../../lib/web/middle-truncate";

/**
 * Right-edge fade only while chips actually overflow AND more lies to the
 * right: a chip cut at the edge must never read as a complete name.
 * 1px tolerance for fractional layout widths.
 */
export function shouldFade(scrollWidth: number, clientWidth: number, scrollLeft: number): boolean {
  if (!(clientWidth > 0) || scrollWidth <= clientWidth + 1) return false;
  return scrollLeft + clientWidth < scrollWidth - 1;
}

/**
 * True while the chat textarea is focused on a coarse pointer (soft keyboard
 * open): the strip gives its row back to the transcript then.
 */
function useTypingOnTouch(): boolean {
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const coarse = () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches;
    const isChat = (t: EventTarget | null) => (t as HTMLElement | null)?.id === "chat-input";
    const onIn = (e: FocusEvent) => {
      if (isChat(e.target) && coarse()) setTyping(true);
    };
    const onOut = (e: FocusEvent) => {
      if (isChat(e.target)) setTyping(false);
    };
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  }, []);
  return typing;
}

/**
 * Pill border + fill, same priority as the overlay cards. Border: current >
 * waiting > PO (weak accent-po/40) > neutral; fill: current > PO (po-soft) >
 * surface. No stripe on pills (reads as a glitch on rounded-full). PO identity
 * is the violet avatar plus the absolute "PO" tag on the top edge (no inline
 * badge: max-w-52 fits a full middleTruncate(18) name), and the aria-label
 * ("Product Owner") speaks it.
 */
export function chipLook({ current, waiting, po }: { current: boolean; waiting: boolean; po: boolean }): string {
  if (current) return "border-2 border-accent-collaboration bg-teal-soft font-semibold text-text-primary";
  if (po) return (waiting ? "border border-orange" : "border border-accent-po/40") + " bg-po-soft text-text-primary hover:bg-po-soft/70";
  const border = waiting ? "border border-orange" : "border border-border";
  return border + " bg-surface text-text-primary hover:bg-border/30";
}

/** Chip width fits a full middleTruncate(18) label (~143px text + ~56px
 *  avatar/padding), so CSS never re-clips the distinguishing suffix. */
function SessionChip({
  s,
  current,
  now,
  onSelect,
  same,
  po = false,
}: {
  s: ProjectSession;
  current: boolean;
  now: number | null;
  /** Plain click on the chip link (the shell then navigates in place). */
  onSelect?: () => void;
  /** Plain click would re-enter the page already shown: cancel it instead. */
  same?: boolean;
  /** This session is the project's PO (resolved once per list by recognizePoSession). */
  po?: boolean;
}) {
  const waiting = needsYou(s);
  const name = displayName(s);
  const look = chipLook({ current, waiting, po });
  return (
    <a
      href={sessionHref(s)}
      aria-current={current ? "page" : undefined}
      aria-label={sessionLabel(s, current, now, po)}
      // A chip has no room for the reason; hover says why it waits.
      title={
        waiting
          ? `${name} — ${statusDetail(s, now)}` + (needsOwnTerminal(s) ? `. ${NO_TERMINAL_TITLE}` : "")
          : name
      }
      data-session-chip={sessionKey(s)}
      onClick={(e) => {
        // Only a plain click navigates in place; modified clicks open a tab.
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        // The chip of the session already shown: cancel the link so the shell
        // neither refetches nor remounts (a remount scrolls to the top).
        if (same) {
          e.preventDefault();
          return;
        }
        onSelect?.();
      }}
      className={
        "relative flex h-11 max-w-52 lg:max-w-56 items-center gap-2 rounded-full pr-3 pl-1 text-sm focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
        look
      }
    >
      <Avatar hero={s.hero} status={s.status} current={current} po={po} />
      <span className={"min-w-0 truncate" + (!s.hero && !current ? " text-text-muted" : "")}>{middleTruncate(name)}</span>
      {s.launchedBy === "pty" && (
        // Terminal-backed session. aria-hidden: sessionLabel() speaks it, and
        // shrink-0: the name truncates first, this glyph is dropped last.
        <span
          aria-hidden="true"
          data-launched-by="pty"
          className="shrink-0 rounded-sm border border-dashed border-text-muted/60 bg-border/20 px-1 py-px font-code text-[10px] font-semibold leading-none text-text-muted"
        >
          ⌨
        </span>
      )}
      {po && (
        // Ring in the strip's real background (bg-surface) so the tag reads as cut out.
        <span
          aria-hidden="true"
          data-po-tag=""
          className="absolute -top-1.5 left-6 rounded-sm bg-accent-po px-1 py-px font-code text-[10px] font-semibold leading-none tracking-wider text-surface ring-2 ring-surface"
        >
          PO
        </span>
      )}
      {waiting && !current && (
        <span
          aria-hidden="true"
          className="absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full bg-orange text-[10px] font-bold text-surface"
        >
          !
        </span>
      )}
    </a>
  );
}

/**
 * "Open terminal" beside a chip that needs you and runs in a use-code-cli pty
 * job: icon + label on desktop, icon-only (named by aria-label) below lg. A
 * sibling of the chip link, never nested in it.
 */
function OpenTerminalChip({ s }: { s: ProjectSession }) {
  const href = openTerminalHref(s);
  if (!href) return null;
  const name = displayName(s);
  return (
    <a
      href={href}
      data-open-terminal=""
      aria-label={"Open terminal of " + name}
      title={"Open terminal of " + name}
      className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full border border-orange bg-surface px-3 text-sm text-text-primary hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none"
    >
      <TerminalIcon className="h-4 w-4 shrink-0" />
      <span className="hidden lg:inline">Open terminal</span>
    </a>
  );
}

/** Pill widths for the placeholder row: chip-like, not all identical. */
const PLACEHOLDER_WIDTHS = ["w-36", "w-32", "w-40", "w-32", "w-36", "w-28"];

/**
 * Same box as the real strip (nav + pt-1.5 pb-0.5 list + h-11 pills + h-11 count
 * button), so real chips replace it in place with zero height change and the
 * transcript / chat input never jump. Static (no animation), hidden from AT.
 */
function StripPlaceholder({ count, typing }: { count: number; typing: boolean }) {
  return (
    <div
      aria-hidden="true"
      data-switcher-placeholder=""
      className={`${typing ? "hidden" : "flex"} w-full items-center gap-1`}
    >
      <ul role="presentation" className="relative flex min-w-0 flex-1 gap-1.5 overflow-hidden pt-1.5 pb-0.5">
        {Array.from({ length: count }, (_, i) => (
          <li
            key={i}
            className={`h-11 max-w-52 shrink-0 rounded-full bg-border/30 lg:max-w-56 ${PLACEHOLDER_WIDTHS[i % PLACEHOLDER_WIDTHS.length]}`}
          />
        ))}
      </ul>
      <span className="h-11 w-14 shrink-0 rounded-full border border-border bg-border/30" />
    </div>
  );
}

/**
 * Quick-switch strip: the first row of the session page's fixed bottom
 * region. Not rendered with nothing to switch to, while loading, or while
 * typing on touch devices.
 */
export default function SwitcherStrip({
  list,
  cur,
  state,
  now,
  expanded,
  onOpen,
  projectSize,
  projectPo,
  settled = false,
}: {
  list: ProjectSession[];
  cur: CurrentRef;
  state: LoadState;
  now: number | null;
  expanded: boolean;
  /** Live sessions in this project, known at SSR (placeholder sizing). */
  projectSize?: number | null;
  /** The project's PO session name (`use-code-cli project` → `po`). */
  projectPo?: string | null;
  /** The page stream answered; a list still loading then means "no peers". */
  settled?: boolean;
  /** Receives the clicked trigger so focus can return to it on close. */
  onOpen: (opener?: HTMLElement | null) => void;
}) {
  const ulRef = useRef<HTMLUListElement>(null);
  const typing = useTypingOnTouch();
  // The route segment the page is displayed at (pid, sessionId or fuzzy name):
  // a chip linking exactly here must not navigate, whatever the shell's
  // string compare says. SSR and jsdom have no location, hence the guard.
  const here =
    typeof window !== "undefined" && window.location
      ? window.location.pathname.match(/^\/my\/session\/([^/?]+)/)?.[1] ?? null
      : null;
  // A clicked chip takes the highlight at once; the page swap follows when
  // the target page JSON arrives (this component then remounts).
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const pendingIndex = pendingKey === null ? -1 : list.findIndex((s, i) => sessionKey(s, i) === pendingKey);
  const index = pendingIndex >= 0 ? pendingIndex : indexOfCurrent(list, cur);
  const visible = state === "ready" && hasOthers(list, cur);
  const placeholders = state === "ready" || settled ? 0 : placeholderCount(projectSize);
  const [fade, setFade] = useState(false);

  // Centre the current chip on load and whenever it moves in the order.
  useEffect(() => {
    const ul = ulRef.current;
    if (!ul || index < 0) return;
    const li = ul.children.item(index) as HTMLElement | null;
    if (!li) return;
    const left = li.offsetLeft - (ul.clientWidth - li.offsetWidth) / 2;
    ul.scrollLeft = Math.max(0, left);
  }, [index, list.length, visible]);

  // Re-measure overflow on mount, list changes, resize (incl. the typing
  // hide/show) and scroll. A class toggle only: nothing animates.
  useEffect(() => {
    const ul = ulRef.current;
    if (!ul) return;
    const measure = () => setFade(shouldFade(ul.scrollWidth, ul.clientWidth, ul.scrollLeft));
    measure();
    ul.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(ul);
    return () => {
      ul.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [list, visible, typing]);

  if (placeholders > 0) return <StripPlaceholder count={placeholders} typing={typing} />;
  if (!visible) return null;

  const others = list.filter((s) => !isCurrent(s, cur));
  const needOthers = others.filter(needsYou).length;
  // One PO per project, resolved over the whole list (never per chip).
  const poSession = recognizePoSession(list, projectPo);

  return (
    <nav
      aria-label="Switch session in this project"
      data-switcher-strip=""
      // Full width, aligned with the toolbar and ChatInput below.
      className={`${typing ? "hidden" : "flex"} w-full items-center gap-1`}
    >
      <ul
        ref={ulRef}
        role="list"
        data-fade={fade ? "" : undefined}
        className={
          "relative flex min-w-0 flex-1 snap-x gap-1.5 overflow-x-auto pt-1.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" +
          (fade ? " [mask-image:linear-gradient(90deg,#000_85%,transparent)]" : "")
        }
      >
        {list.map((s, i) => (
          <li key={sessionKey(s, i)} className="flex shrink-0 snap-start items-center gap-1">
            <SessionChip
              s={s}
              current={i === index}
              now={now}
              po={s === poSession}
              same={isSameSession(s, cur, here)}
              onSelect={() => setPendingKey(sessionKey(s, i))}
            />
            <OpenTerminalChip s={s} />
          </li>
        ))}
      </ul>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={expanded}
        aria-controls="session-switcher"
        aria-label={
          `All ${list.length} sessions in this project` +
          (needOthers ? `, ${needOthers} need${needOthers === 1 ? "s" : ""} you` : "")
        }
        onClick={(e) => onOpen(e.currentTarget)}
        data-switcher-open=""
        className={
          "flex h-11 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-3 text-xs text-text-muted hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
          (needOthers ? "border-orange" : "border-border")
        }
      >
        <span className="font-code tabular-nums">{list.length}</span>
        {needOthers > 0 && <span aria-hidden="true" className="size-2 rounded-full bg-orange" />}
        <span aria-hidden="true">▴</span>
      </button>
    </nav>
  );
}
