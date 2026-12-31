import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SESSION_PEERS_TTL_MS } from "../../../../config/constants";
import { recognizePoSession } from "../../../../lib/po-session";
import { matchCommand, PALETTE_COMMANDS, subCommand, type PaletteCommandDef } from "../../../../lib/palette-commands";
import { navigateTo } from "../../../../lib/web/app-shell";
import IconLink from "../../../../lib/ui/atoms/IconLink";
import { ChatPlusIcon, SearchIcon, TerminalIcon } from "../../../../lib/web/icons";
import Avatar from "./Avatar.client";
import { NoReplyNeeded, questionKey } from "../../sessions/no-reply-needed";
import { STOP_BUSY, StopSessionConfirm } from "../../sessions/stop-confirm";
import {
  canStop,
  displayName,
  filterSessions,
  formatAgo,
  isCurrent,
  PO_STRIPE,
  needsOwnTerminal,
  needsYouCount,
  NO_TERMINAL_TITLE,
  openTerminalHref,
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
  type SwitcherState,
  type SwitcherTab,
} from "./project-sessions";
import { barButton, ctrlBox, ctrlButton, dialogClass, DialogHeader, sheetPadding, tabClass, useModalDialog } from "./modal-dialog";
import { asksUserQuestion, needsYou } from "../../../../lib/needs-you/waiting-text";
import { fitName, middleTruncate } from "../../../../lib/web/middle-truncate";

/** INFO: The fallback focus target when the switcher closes and its opener is gone. */
function focusTrigger(): void {
  const triggers = Array.from(document.querySelectorAll<HTMLElement>("[data-switcher-open]"));
  // REASON: The strip hides while the user types on a touch device, so a rendered trigger is preferred. Without layout,
  // as in tests, no trigger has client rects and the first one is used.
  (triggers.find((el) => el.getClientRects().length > 0) ?? triggers[0])?.focus();
}

/**
 * INFO: Prefix of a command row's selection key. Session keys are ids, names or `#n` and never start with it, so one
 * `selectedKey` can hold either kind. A null key selects the first matching command row, if any.
 */
const CMD_KEY = "$cmd:";
const commandKey = (id: string): string => CMD_KEY + id;
const commandIdOf = (key: string | null | undefined): string | null =>
  key?.startsWith(CMD_KEY) ? key.slice(CMD_KEY.length) : null;

/**
 * INFO: Alt+←/→ moves one selection through the command rows, then the cards, in rendered order, and wraps at both
 * ends. With nothing selected, → starts at the first item and ← at the last. The result is the key to select.
 */
function stepSelection(dialog: HTMLElement, step: 1 | -1): string | null {
  const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-command-row]"));
  const cards = Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]"));
  const items = [...rows, ...cards];
  if (items.length === 0) return null;
  // REASON: The ringed card comes first because focus stays in the filter; a focused Stop button counts as its card.
  const active = document.activeElement as HTMLElement | null;
  const from =
    dialog.querySelector<HTMLElement>("[data-session-card][data-card-selected]") ??
    active?.closest("[data-card-wrap]")?.querySelector<HTMLElement>("[data-session-card]") ??
    dialog.querySelector<HTMLElement>('[data-command-row][aria-selected="true"]') ??
    active;
  const at = from ? items.indexOf(from) : -1;
  const next = items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]!;
  next.scrollIntoView?.({ block: "nearest" });
  // REASON: Card links have no href, so Chrome cannot focus them. Focus left on a Stop button would make the next Enter
  // stop the wrong session, so it always moves to the filter.
  dialog.querySelector<HTMLElement>("#session-switcher-search")?.focus();
  const id = next.getAttribute("data-command-row");
  return id !== null ? commandKey(id) : next.getAttribute("data-session-card");
}

/** INFO: Characters. CardName uses this budget only when it cannot measure the text because there is no canvas. */
export const CARD_NAME_MAX = 22;

/**
 * INFO: Border priority is current, waiting, PO, neutral; fill priority is current, PO, neutral. The PO border is weak
 * on purpose, because the violet avatar, stripe and chip already mark the PO in every state.
 */
export function cardLook({ current, waiting, po }: { current: boolean; waiting: boolean; po: boolean }): string {
  if (current) return "border-2 border-accent-collaboration bg-teal-soft";
  if (po) return (waiting ? "border border-orange" : "border border-accent-po/40") + " bg-po-soft hover:bg-po-soft/70";
  const border = waiting ? "border border-orange" : "border border-border";
  return border + " bg-surface hover:bg-border/20";
}

/**
 * REASON: Milliseconds. The server caches peers for SESSION_PEERS_TTL_MS, so a stopped card must stay hidden for longer
 * than that.
 */
export const STOP_HIDE_MS = SESSION_PEERS_TTL_MS + 3_000;
export const CARD_NAME_MAX_SHEET = 15;

export interface CommandRun {
  id: string;
  state: "running" | "done" | "error";
  /** INFO: The CLI's text on success, or the error message on failure. */
  text: string;
  ms?: number;
}

/** INFO: 24 gives "24ms" and 1300 gives "1.3s". */
function formatRunTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const COMMAND_LIST_ID = "session-switcher-commands";
const commandRowId = (id: string) => `session-switcher-command-${id}`;

/**
 * INFO: Renders `$ use-code-cli session <target> · Session info [Run ↵]`, where the target is always the current
 * session. The sheet drops the description and the word "Run" to leave room for the command line.
 */
function CommandRow({
  def,
  hit,
  target,
  sheet,
  running,
  open,
  selected,
  onRun,
}: {
  def: PaletteCommandDef;
  /** INFO: False while a card is ringed, because the switcher has only one selection. */
  selected: boolean;
  /** INFO: The matched part of the sub-command to underline, as [start, length]. */
  hit: [number, number] | null;
  target: string;
  sheet: boolean;
  running: boolean;
  /** INFO: True while the output panel shows under this row, which squares the row's bottom corners. */
  open: boolean;
  onRun: (def: PaletteCommandDef) => void;
}) {
  const sub = subCommand(def);
  const prefix = def.cli.slice(0, def.cli.length - sub.length).trim();
  const line = `${def.cli} ${target}`;
  const subText = hit ? (
    <>
      <span className="underline decoration-accent-collaboration decoration-2 underline-offset-[3px]">
        {sub.slice(hit[0], hit[0] + hit[1])}
      </span>
      {sub.slice(hit[0] + hit[1])}
    </>
  ) : (
    sub
  );
  return (
    <li
      id={commandRowId(def.id)}
      role="option"
      aria-selected={selected}
      aria-label={`${line}, ${def.desc}`}
      data-command-row={def.id}
      // REASON: The filter is the combobox that owns the keyboard, so a press on a row must not take its focus.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onRun(def)}
      className={
        "flex cursor-pointer items-center gap-2.5 border pr-1.5 pl-2.5 " +
        (selected ? "border-accent-collaboration bg-teal-soft " : "border-border bg-surface hover:bg-border/20 ") +
        (sheet ? "min-h-12 " : "min-h-11 ") +
        (open ? "rounded-t-lg" : "rounded-lg")
      }
    >
      <span aria-hidden="true" className="shrink-0 font-code text-[13px] font-semibold text-accent-collaboration">
        $
      </span>
      <code
        aria-hidden="true"
        className={"flex min-w-0 gap-[1ch] whitespace-nowrap font-code " + (sheet ? "text-[12px]" : "text-[13px]")}
      >
        {/* REASON: The prefix must shrink to 2ch before the target truncates. A weighted flex-shrink still takes a
            subpixel from the target and draws its ellipsis, so this group never shrinks and is capped at the width
            the prefix leaves. */}
        <span className="min-w-[2ch] shrink truncate text-text-muted">{prefix}</span>
        <span className="flex max-w-[calc(100%-3ch)] min-w-0 shrink-0 gap-[1ch]">
          <span className="shrink-0 text-text-primary">{subText}</span>
          <span className="min-w-[6ch] truncate text-accent-collaboration" title={target}>
            {target}
          </span>
        </span>
      </code>
      {!sheet && (
        <span aria-hidden="true" className="shrink-0 text-[13px] whitespace-nowrap text-text-muted">
          · {def.desc}
        </span>
      )}
      <button
        type="button"
        tabIndex={-1}
        data-command-run=""
        disabled={running}
        aria-busy={running || undefined}
        aria-label={running ? `Running ${line}` : `Run ${line}`}
        className={
          "ml-auto inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border font-code text-xs font-semibold disabled:cursor-progress disabled:opacity-70 " +
          (selected
            ? "border-accent-collaboration bg-accent-collaboration text-surface "
            : "border-border bg-surface text-text-primary ") +
          (sheet ? "w-10 px-0" : "px-2.5")
        }
      >
        {running ? (
          <>
            <span
              aria-hidden="true"
              className="h-3 w-3 animate-spin rounded-full border-2 border-current border-r-transparent"
            />
            {!sheet && <span>Running</span>}
          </>
        ) : sheet ? (
          <span aria-hidden="true">↵</span>
        ) : (
          <span aria-hidden="true">Run ↵</span>
        )}
      </button>
    </li>
  );
}

function CommandOutput({
  def,
  run,
  sheet,
  onClear,
}: {
  def: PaletteCommandDef;
  run: CommandRun;
  sheet: boolean;
  onClear: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const failed = run.state === "error";
  const time = formatRunTime(run.ms);
  return (
    <div
      role="region"
      aria-label={`Output of ${def.cli}`}
      data-command-output={run.state}
      className="rounded-b-lg border border-t-0 border-border bg-paper"
    >
      <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5 font-code text-xs text-text-muted">
        {failed ? (
          <span className="font-semibold text-orange">✕ failed</span>
        ) : (
          <span>
            <span className="font-semibold text-accent-collaboration">✓ done</span>
            {time ? ` · ${time}` : ""}
          </span>
        )}
        <button
          type="button"
          data-command-copy=""
          className={barButton + " ml-auto"}
          onClick={() => {
            void navigator.clipboard?.writeText(run.text).then(
              () => setCopied(true),
              () => {},
            );
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" data-command-clear="" aria-label="Close output" className={barButton} onClick={onClear}>
          ✕
        </button>
      </div>
      <pre
        className={
          // REASON: Successful output is aligned in columns, so it scrolls sideways and never wraps. A failure is
          // prose, so it wraps.
          "overflow-auto px-3 py-2.5 font-code text-xs leading-relaxed text-text-primary dark:[color-scheme:dark] " +
          (sheet ? "max-h-[300px] " : "max-h-[260px] ") +
          (failed ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre")
        }
      >
        {run.text}
      </pre>
    </div>
  );
}

/**
 * REASON: A card click and Enter on a ringed card share this function, so both behave the same. navigateTo swaps the
 * page in place through the app shell, or loads it normally when there is no shell.
 */
function switchTo(s: ProjectSession, current: boolean, onClose?: () => void): void {
  if (!current) navigateTo(sessionHref(s), { restoreToBottom: true });
  onClose?.();
}

/**
 * REASON: The name is shortened in its middle to the card's measured width. With only a character budget, wide letters
 * overflow and CSS cuts off the end of the name.
 */
function CardName({ name, budget }: { name: string; budget: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fitted, setFitted] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const ctx = document.createElement("canvas").getContext?.("2d");
    if (!el || !ctx) return setFitted(null);
    const fit = () => {
      const { fontWeight, fontSize, fontFamily } = window.getComputedStyle(el);
      ctx.font = `${fontWeight} ${fontSize} ${fontFamily}`;
      // REASON: clientWidth is rounded, so 1px is kept spare.
      if (el.clientWidth) setFitted(fitName(name, el.clientWidth - 1, (text) => ctx.measureText(text).width));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [name]);
  return (
    <span ref={ref} className="truncate font-semibold text-text-primary" title={name}>
      {fitted ?? middleTruncate(name, budget)}
    </span>
  );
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
  stopLocked = stopping,
  onNoReply,
  onClose,
  po = false,
  compact = false,
}: {
  s: ProjectSession;
  /** INFO: True in the sheet layout, where "Open terminal" shows only its icon. */
  compact?: boolean;
  current: boolean;
  now: number | null;
  /** INFO: True when this session is the project's PO. The list resolves it once with recognizePoSession. */
  po?: boolean;
  /** INFO: Characters. The name budget for this layout, sheet or dialog. */
  nameMax?: number;
  /** INFO: True when Alt+←/→ selected this card. Its ring does not depend on :focus-visible. */
  selected?: boolean;
  /** INFO: Must equal the key that the switcher compares with `selectedKey`. */
  cardKey?: string;
  onStop?: (s: ProjectSession) => void;
  /** INFO: True while a stop request for this card is in flight. */
  stopping?: boolean;
  /** REASON: Only one stop runs at a time, so this is true while any card's stop is in flight. */
  stopLocked?: boolean;
  /**
   * INFO: Called after the user marks this card's question "No reply needed". `focusFree` is false when the user moved
   * the focus to another control during the save.
   */
  onNoReply?: (s: ProjectSession, focusFree: boolean) => void;
  /**
   * INFO: Closes the switcher after a card click, also when the card is the current session. A click that ends a text
   * selection does not call it.
   */
  onClose?: () => void;
}) {
  const waiting = needsYou(s);
  const name = displayName(s);
  const prompt = String(s.lastPrompt || "").trim();
  const ago = formatAgo(s.updatedAt, now);
  const reason = statusReason(s, now);
  const showStop = !!onStop && canStop(s);
  // INFO: Set only for a session that needs the user and runs in a use-code-cli pty job, which can be answered in its
  // web terminal.
  const terminal = openTerminalHref(s);
  // REASON: Only a question can be dismissed; a session blocked on a terminal prompt still needs an answer.
  const showNoReply = !!onNoReply && !!stopTarget(s) && asksUserQuestion(s);
  const look = cardLook({ current, waiting, po });
  // REASON: "Current" must stay whole, so a narrow header hides the ⌨ chip first and then the PO chip. The limits come
  // from measured widths in px: avatar 44, PO 25, ⌨ 16, "Current" 51, and gaps of 8.
  const poChipFit = current ? " hidden @min-[138px]:block" : "";
  const kbdChipFit = current ? " hidden @min-[164px]:block" : "";
  // REASON: A button inside <a> is invalid HTML, so Stop is a sibling of the card link, laid over the link's reserved
  // bottom padding.
  return (
    // INFO: The "card" container lets "Open terminal" show its label only when the card is wide enough for it beside
    // Stop.
    <div className="@container/card relative h-full" data-card-wrap="">
      <a
        // REASON: The link has no href, because an href stops the user from selecting the card's text.
        draggable={false}
        onClick={(e) => {
          // REASON: A click that ends a text selection must not switch sessions, because that would lose the selection.
          // Clicks with a modifier key or another mouse button do nothing.
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          if (window.getSelection()?.toString()) {
            e.preventDefault();
            return;
          }
          switchTo(s, current, onClose);
        }}
        aria-current={current ? "page" : undefined}
        aria-label={sessionLabel(s, current, now, po)}
        title={needsOwnTerminal(s) ? NO_TERMINAL_TITLE : undefined}
        data-session-card={cardKey}
        data-card-selected={selected ? "" : undefined}
        data-card-name={name}
        className={
          // REASON: The scroll margin keeps the selected card's ring and its offset in view after scrollIntoView.
          "flex h-full scroll-m-2 flex-col gap-1.5 rounded-lg p-3 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
          // INFO: The bottom padding reserves one button row, or two when "No reply needed" sits above it.
          (showNoReply ? (compact ? "pb-28 " : "pb-23 ") : showStop || terminal ? (compact ? "pb-14 " : "pb-12 ") : "") +
          // REASON: The current card already has a 2px teal border, so the ring is offset to still show that it is
          // selected.
          (selected ? "ring-2 ring-accent-collaboration ring-offset-2 ring-offset-surface " : "") +
          (po ? PO_STRIPE + " " : "") +
          look
        }
      >
        <div className="@container flex items-center gap-2" data-card-head="">
          <Avatar hero={s.hero} status={s.status} current={current} po={po} size="lg" />
          {po && (
            // REASON: The chip is hidden from screen readers because the link's aria-label already says "Product
            // Owner".
            <span
              aria-hidden="true"
              title="Product Owner"
              data-po-chip=""
              className={
                "shrink-0 rounded-sm bg-accent-po px-1.5 py-0.5 font-code text-[10px] font-semibold leading-none tracking-wider text-surface uppercase" +
                poChipFit
              }
            >
              PO
            </span>
          )}
          {s.launchedBy === "pty" && (
            // REASON: The chip is hidden from screen readers because sessionLabel() already says "(launched from a
            // terminal)". It never shrinks, so the "ago" text gives way first.
            <span
              aria-hidden="true"
              data-launched-by="pty"
              className={
                "shrink-0 rounded-sm border border-dashed border-text-muted/60 bg-border/20 px-1 py-px font-code text-[10px] font-semibold leading-none text-text-muted" +
                kbdChipFit
              }
            >
              ⌨
            </span>
          )}
          {/* REASON: The "ago" text is the least important part of the header, so only it may shrink; "Current"
              stays whole. */}
          <span
            data-card-when=""
            className={
              "ml-auto font-code text-xs text-text-muted" + (current ? " shrink-0 whitespace-nowrap" : " min-w-0 truncate")
            }
          >
            {current ? <span className="font-semibold text-text-primary">Current</span> : ago}
          </span>
        </div>
        <CardName name={name} budget={nameMax} />
        <span
          className={"truncate font-code text-xs " + (waiting ? "text-orange" : "text-text-muted")}
          title={statusDetail(s, now)}
        >
          {`${s.hero || "no hero"} · ${statusWord(s)}`}
        </span>
        {waiting && reason && (
          // REASON: The reason has its own line so that the 2-column sheet does not clip it. The title and the link's
          // aria-label hold the full text.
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
      {showNoReply && (
        // REASON: A sheet card has no room for this button beside the other two, so it has its own row.
        <div className={"pointer-events-none absolute inset-x-3 flex " + (compact ? "bottom-15" : "bottom-13.5")}>
          <NoReplyNeeded
            key={questionKey(s)}
            s={s}
            className={"pointer-events-auto " + (compact ? "h-11 w-full px-2" : "h-[30px] px-2.5")}
            onDone={(focusFree) => onNoReply!(s, focusFree)}
          />
        </div>
      )}
      {(showStop || terminal) && (
        // REASON: One flex row keeps the two buttons from overlapping. The row ignores the pointer, so a press between
        // the buttons reaches the card. Tab goes to Stop first, although "Open terminal" is drawn on its left.
        <div className={"pointer-events-none absolute inset-x-3 flex items-end gap-2 " + (compact ? "bottom-2" : "bottom-3")} data-card-actions="">
          {showStop && (
            // INFO: The desktop size matches the Stop button on the sessions page; the sheet size is a 44px touch
            // target.
            <button
              type="button"
              data-card-stop=""
              className={
                "pointer-events-auto ml-auto shrink-0 cursor-pointer whitespace-nowrap rounded-sm border border-border bg-surface text-text-primary hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                (compact ? "h-11 min-w-11 px-2" : "px-3 py-1")
              }
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                // REASON: Safari does not focus a clicked button, so it is focused here. Cancel in the confirm dialog
                // can then return the focus to it.
                e.currentTarget.focus();
                onStop!(s);
              }}
              disabled={stopLocked}
              aria-label={"Stop session " + name}
              aria-busy={stopping}
            >
              {stopping ? "Stopping…" : "Stop"}
            </button>
          )}
          {terminal && (
            // REASON: A sheet card is too narrow for this link beside "Stopping…", so the link hides until the stop
            // ends. The row's space stays reserved, so nothing moves.
            <a
              href={terminal}
              data-open-terminal=""
              aria-label={"Open terminal of " + name}
              title={"Open terminal of " + name}
              className={
                (compact && stopping ? "hidden " : "inline-flex ") +
                "pointer-events-auto order-first shrink-0 items-center justify-center gap-1.5 rounded-sm border border-orange bg-surface text-sm text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                (compact ? "h-11 w-11 px-0" : "h-[30px] px-2.5")
              }
            >
              <TerminalIcon className="h-4 w-4 shrink-0" />
              {/* INFO: 288px fits "Open terminal" (about 136px), a gap, "Stopping…" (about 101px) and the 12px
                  insets. On a narrower card only the icon shows, and aria-label and title still hold the name. */}
              {!compact && <span className={showStop ? "hidden @min-[288px]/card:inline" : undefined}>Open terminal</span>}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/** INFO: `hit` is the part of the sub-command to underline, as [start, length], or null when there is none. */
function matchingCommands(query: string): { def: PaletteCommandDef; hit: [number, number] | null }[] {
  const out: { def: PaletteCommandDef; hit: [number, number] | null }[] = [];
  for (const def of PALETTE_COMMANDS) {
    const m = matchCommand(query, def);
    if (m) out.push({ def, hit: m.hit });
  }
  return out;
}

/** INFO: The "Sessions and commands" modal is a bottom sheet below 1024px and a centred dialog from 1024px up. */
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
  initialQuery,
  initialSelectedKey,
  initialTab,
  stateRef,
  currentProcess,
  onCurrentStopped,
}: {
  open: boolean;
  onClose: () => void;
  list: ProjectSession[];
  cur: CurrentRef;
  state: LoadState;
  now: number | null;
  cwd?: string | null;
  /** INFO: The project's PO session name, from the `po` field of `use-code-cli project`. */
  projectPo?: string | null;
  /** INFO: The trigger that opened the dialog. Focus returns to it on close. */
  openerRef?: React.RefObject<HTMLElement | null>;
  /**
   * INFO: The filter, ringed card and tab to restore. They are read only when the switcher opens; without them it opens
   * fresh.
   */
  initialQuery?: string;
  initialSelectedKey?: string | null;
  initialTab?: SwitcherTab;
  /** INFO: Holds what the open switcher shows, or null while it is closed, for the page's snapshot. */
  stateRef?: React.MutableRefObject<SwitcherState | null>;
  /** INFO: Returns the processId behind the current session. It is read when that session is stopped. */
  currentProcess?: () => string | null;
  /**
   * INFO: Called after the current session is stopped from its card. The page then goes offline and closes the
   * switcher.
   */
  onCurrentStopped?: () => void;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<SwitcherTab>("all");
  const [query, setQuery] = useState("");
  // REASON: Selection is tracked separately from focus, because Chrome does not apply :focus-visible to programmatic
  // focus.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  /** INFO: Screen reader text for the card that Alt+←/→ selected. It stays empty on open and while typing. */
  const [cardAnnounce, setCardAnnounce] = useState("");
  /**
   * INFO: Opens the ringed card or runs the selected command row. It returns false when that item is no longer
   * rendered.
   */
  const openSelectedRef = useRef<(key: string) => boolean>(() => false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabAllRef = useRef<HTMLButtonElement>(null);
  const tabNeedsRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const desktopRef = useRef(desktop);
  desktopRef.current = desktop;
  const initialRef = useRef({ initialQuery, initialSelectedKey, initialTab });
  initialRef.current = { initialQuery, initialSelectedKey, initialTab };
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const [stopping, setStopping] = useState<string | null>(null);
  // REASON: `current` is saved when the user presses Stop, because a /clear before they confirm gives the page a new
  // session id.
  const [confirming, setConfirming] = useState<{ s: ProjectSession; current: boolean } | null>(null);
  const [stopError, setStopError] = useState<{ key: string; text: string } | null>(null);
  /** REASON: The sheet focuses the open tab instead of the search field, so that the soft keyboard does not pop up. */
  const focusHome = () => {
    if (desktopRef.current) searchRef.current?.focus();
    else (tabRef.current === "needs" ? tabNeedsRef : tabAllRef).current?.focus();
  };
  // REASON: Stop buttons are disabled during a stop, which drops the focus. Afterwards it returns to the button that
  // failed, or to focusHome when that card is gone, unless the user has moved on to another control.
  const stopRan = useRef(false);
  useEffect(() => {
    if (stopping || !stopRan.current) {
      stopRan.current = !!stopping;
      return;
    }
    stopRan.current = false;
    const active = document.activeElement;
    if (active?.closest('[role="dialog"]') && !active.closest("[data-card-stop]")) return;
    const failedCard =
      stopError &&
      Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("[data-session-card]") ?? []).find(
        (card) => card.getAttribute("data-session-card") === stopError.key,
      );
    const button = failedCard?.closest("[data-card-wrap]")?.querySelector<HTMLElement>("[data-card-stop]");
    if (button) button.focus();
    else focusHome();
  }, [stopping]);
  const [stopped, setStopped] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * REASON: Questions marked "No reply needed" here are hidden at once, because the server's peers list updates later.
   */
  const [noReply, setNoReply] = useState<ReadonlySet<string>>(() => new Set());
  const stopTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** INFO: Ends the scroll hold of a text selection drag in the panel, or null when there is none. */
  const panelHoldRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopTimers.current.forEach(clearTimeout), []);
  // REASON: Escape can unmount the dialog during a drag, which would leave the hold's window listeners behind.
  useEffect(() => () => panelHoldRef.current?.(), []);

  // INFO: Only one command runs at a time. Closing the switcher aborts it.
  const [commandRun, setCommandRun] = useState<CommandRun | null>(null);
  const commandAbort = useRef<AbortController | null>(null);
  const dropCommandRun = () => {
    commandAbort.current?.abort();
    commandAbort.current = null;
    setCommandRun(null);
  };
  useEffect(() => () => commandAbort.current?.abort(), []);

  const stopSession = async (s: ProjectSession, current: boolean) => {
    const name = stopTarget(s);
    if (!name) return;
    const failed = (why: string) => setStopError({ key: name, text: `Could not stop ${displayName(s)}: ${why}` });
    if (stopping) return failed(STOP_BUSY);
    setStopping(name);
    setStopError(null);
    const process = current ? currentProcess?.() : null;
    let error = "";
    try {
      const r = await fetch("/my/api/session/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // INFO: The server log records `confirmed`. Only the confirm dialog leads here, so it is always true.
        body: JSON.stringify({ name, confirmed: true, ...(process && { process }) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d?.success === false) {
        error = String(d?.error || `request failed (${r.status})`);
      } else if (current) {
        onCurrentStopped?.();
      } else {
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
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // REASON: Both states are set together, so one render enables the button and shows the error.
    setStopping(null);
    if (error) failed(error);
  };

  useEffect(() => {
    if (!open) return;
    // REASON: An open confirm is dropped, because it would otherwise reappear when the switcher reopens.
    setConfirming(null);
    const init = initialRef.current;
    const restoredKey = init.initialSelectedKey ?? null;
    setQuery(init.initialQuery ?? "");
    setSelectedKey(restoredKey);
    setCardAnnounce("");
    if (init.initialTab) setTab(init.initialTab);
    dropCommandRun();
    return () => {
      setStopError(null);
      // REASON: Command output belongs to one opening of the switcher, so a run still in flight is aborted on close.
      commandAbort.current?.abort();
      commandAbort.current = null;
    };
  }, [open]);

  useModalDialog(open, {
    dialogRef,
    openerRef,
    onClose,
    returnFocus: focusTrigger,
    onOpen: () => {
      focusHome();
      const restoredKey = initialRef.current.initialSelectedKey;
      if (restoredKey) {
        const card = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>("[data-session-card]") ?? [],
        ).find((el) => el.getAttribute("data-session-card") === restoredKey);
        card?.scrollIntoView?.({ block: "nearest" });
      }
    },
    onKey: (event) => {
      // REASON: The open switcher owns Alt+←/→, even in the search field, where they would otherwise jump by word. The
      // page's own shortcuts for switching sessions do not run meanwhile.
      const altArrowOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
      if (altArrowOnly && (event.code === "ArrowLeft" || event.code === "ArrowRight")) {
        const dialog = dialogRef.current;
        if (!dialog) return true;
        event.preventDefault();
        const key = stepSelection(dialog, event.code === "ArrowRight" ? 1 : -1);
        setSelectedKey(key);
        // REASON: A card is not an option of the command listbox, so aria-activedescendant cannot name it and a polite
        // live region announces it. A command row needs no announcement.
        const card =
          key && commandIdOf(key) === null
            ? Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]")).find(
                (el) => el.getAttribute("data-session-card") === key,
              )
            : undefined;
        setCardAnnounce(card ? (card.getAttribute("data-card-name") ?? "") + (card.hasAttribute("aria-current") ? ", current" : "") : "");
        return true;
      }
      // REASON: Enter acts on the selection only from the filter, the dialog itself or a card, so that a focused
      // control such as a tab, Stop or Copy keeps its own Enter. With no selection, the filter's own handler runs the
      // first command row.
      if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing) {
        const key = selectedKeyRef.current;
        const dialog = dialogRef.current;
        if (!key || !dialog) return true;
        const active = document.activeElement as HTMLElement | null;
        const fromHere =
          !active ||
          active === document.body ||
          active === dialog ||
          active === searchRef.current ||
          !!active.closest("[data-session-card]");
        if (!fromHere) return true;
        if (openSelectedRef.current(key)) event.preventDefault();
        return true;
      }
      return false;
    },
  });

  // REASON: This is written on every render, so a snapshot taken when the user leaves matches what is on screen.
  if (stateRef) stateRef.current = open ? { query, selectedKey, tab } : null;

  if (!open) return null;

  // REASON: The peers list still holds a stopped session for a while, so it is left out of every count and the grid
  // here.
  const live = stopped.size ? list.filter((s) => !stopped.has(stopTarget(s))) : list;
  const shown = noReply.size ? live.map((s) => (s.asksUser && noReply.has(questionKey(s)) ? { ...s, asksUser: null } : s)) : live;
  const needs = needsYouCount(shown);
  const rows = filterSessions(shown, tab, query);
  // REASON: The PO is resolved from the full list, so a tab or a search filter never moves the marker to another
  // session.
  const poSession = recognizePoSession(shown, projectPo);
  const q = query.trim();
  // INFO: Commands always run on the session being viewed, never on a ringed card.
  const currentSession = list.find((s) => isCurrent(s, cur));
  const commandTarget = (currentSession ? displayName(currentSession) : "") || cur.name || cur.sessionId || "";
  const commands = commandTarget ? matchingCommands(query) : [];
  const shownRun = commandRun && commands.some((c) => c.def.id === commandRun.id) ? commandRun : null;
  const runCommand = async (def: PaletteCommandDef) => {
    if (commandRun?.state === "running" || !commandTarget) return;
    // INFO: Running a command makes its row the selection. The first row's key is null.
    setSelectedKey(def.id === commands[0]?.def.id ? null : commandKey(def.id));
    const controller = new AbortController();
    commandAbort.current = controller;
    const started = performance.now();
    setCommandRun({ id: def.id, state: "running", text: "" });
    let next: CommandRun;
    try {
      const r = await fetch("/my/api/session/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: def.id, target: commandTarget }),
        signal: controller.signal,
      });
      const d = await r.json().catch(() => ({}));
      const ms = typeof d?.ms === "number" ? d.ms : performance.now() - started;
      next =
        r.ok && d?.success !== false
          ? { id: def.id, state: "done", text: String(d?.message ?? ""), ms }
          : { id: def.id, state: "error", text: String(d?.error || d?.message || `Request failed (${r.status})`), ms };
    } catch (err) {
      if (controller.signal.aborted) return;
      next = { id: def.id, state: "error", text: err instanceof Error ? err.message : String(err) };
    }
    // REASON: The output may have been closed, cleared or replaced during the request, so a late reply is dropped.
    if (controller.signal.aborted || commandAbort.current !== controller) return;
    commandAbort.current = null;
    setCommandRun(next);
  };
  // REASON: The selected command can stop matching the filter, so its key then falls back to the first row, as null
  // does.
  const pickedCommand = commandIdOf(selectedKey);
  const selectedCommand =
    !selectedKey || (pickedCommand !== null && !commands.some((c) => c.def.id === pickedCommand))
      ? (commands[0]?.def ?? null)
      : (commands.find((c) => c.def.id === pickedCommand)?.def ?? null);
  openSelectedRef.current = (key) => {
    if (commandIdOf(key) !== null) {
      if (!selectedCommand) return false;
      void runCommand(selectedCommand);
      return true;
    }
    const i = rows.findIndex((s, n) => sessionKey(s, n) === key);
    if (i < 0) return false;
    switchTo(rows[i]!, isCurrent(rows[i]!, cur), onCloseRef.current);
    return true;
  };
  // REASON: A new tab or filter text renders different cards, so the old selection is dropped.
  const selectTab = (next: SwitcherTab) => {
    setTab(next);
    setSelectedKey(null);
    setCardAnnounce("");
    (next === "needs" ? tabNeedsRef : tabAllRef).current?.focus();
  };
  const search = (value: string) => {
    setQuery(value);
    setSelectedKey(null);
    setCardAnnounce("");
    // INFO: Output stays only while its command still matches the filter.
    if (commandRun && !matchingCommands(value).some((c) => c.def.id === commandRun.id)) dropCommandRun();
  };
  const container = dialogClass(desktop, desktop ? "max-h-[calc(100dvh-8rem)]" : "max-h-[85dvh]");

  const tabs = (
    <div
      role="tablist"
      aria-label="Filter sessions"
      className={`${desktop ? "flex" : "grid grid-cols-2"} gap-0.5 p-1 ${ctrlBox}`}
      onKeyDown={(e) => {
        // REASON: Alt+←/→ selects a card, so arrows with a modifier key must not switch tabs.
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
        className={tabClass(desktop, tab === "all")}
        onClick={() => selectTab("all")}
      >
        All{" "}
        <span className="font-code text-xs leading-none tabular-nums">{shown.length}</span>
      </button>
      <button
        ref={tabNeedsRef}
        type="button"
        role="tab"
        id="session-switcher-tab-needs"
        aria-selected={tab === "needs"}
        aria-controls="session-switcher-panel"
        tabIndex={tab === "needs" ? 0 : -1}
        className={tabClass(desktop, tab === "needs")}
        onClick={() => selectTab("needs")}
      >
        Needs you{" "}
        {needs > 0 && (
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-orange px-1.5 font-code text-xs leading-none tabular-nums text-surface">{needs}</span>
        )}
      </button>
    </div>
  );

  // INFO: The link matches "Create session" on the Sessions and Project pages.
  const newSessionHref = cwd ? `/my/sessions/new?project=${encodeURIComponent(cwd)}` : "/my/sessions/new";
  const newSession = desktop ? (
    <a href={newSessionHref} title="Create session" aria-label="Create session" className={`${ctrlButton} w-11`}>
      <ChatPlusIcon />
    </a>
  ) : (
    <IconLink href={newSessionHref} label="Create session" icon={<ChatPlusIcon />} className="rounded-lg!" />
  );

  let body: React.ReactNode;
  if (state === "loading") {
    body = <p className="py-2 text-sm text-text-muted">Loading sessions…</p>;
  } else if (rows.length === 0) {
    // REASON: A matching command row is a result, so "No sessions match" would be wrong.
    body = commands.length > 0 ? null : (
      <p className="py-2 text-sm text-text-muted" data-switcher-empty="">
        {q
          ? `No sessions match “${q}”.`
          : tab === "needs"
            ? "Nothing needs you right now."
            : // REASON: Commands still work without any sessions, so the text says how to reach them.
              `No other sessions here. Type to find a command, e.g. ${subCommand(PALETTE_COMMANDS[0]!)}.`}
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
                // REASON: poSession comes from the full list, so filtering the rows does not change which card is the
                // PO.
                po={s === poSession}
                nameMax={desktop ? CARD_NAME_MAX : CARD_NAME_MAX_SHEET}
                compact={!desktop}
                selected={key === selectedKey}
                cardKey={key}
                onStop={(session) => setConfirming({ s: session, current: isCurrent(session, cur) })}
                stopping={stopping !== null && stopping === stopTarget(s)}
                stopLocked={stopping !== null}
                onNoReply={(session, focusFree) => {
                  setNoReply((prev) => new Set(prev).add(questionKey(session)));
                  // REASON: The card leaves the "Needs you" tab and takes the focus with it, so the focus is moved. The
                  // ref holds the tab that is open now, because the user can switch tabs during the save.
                  if (focusFree && tabRef.current === "needs") focusHome();
                }}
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
        // REASON: "Open terminal" leaves the page, so its card becomes the one to ring on return. The capture phase
        // runs before the link navigates, so the page's snapshot already holds this key.
        onClickCapture={(e) => {
          const link = (e.target as Element | null)?.closest?.("[data-open-terminal]");
          const key = link
            ?.closest("[data-card-wrap]")
            ?.querySelector("[data-session-card]")
            ?.getAttribute("data-session-card");
          if (!key) return;
          if (stateRef?.current) stateRef.current = { ...stateRef.current, selectedKey: key };
          setSelectedKey(key);
        }}
        className={container}
        style={sheetPadding(desktop)}
      >
        <DialogHeader
          desktop={desktop}
          titleId="session-switcher-title"
          title="Sessions and commands"
          cwd={cwd}
          detail={`${shown.length} session${shown.length === 1 ? "" : "s"}`}
          onClose={onClose}
        >
          {desktop && tabs}
          {newSession}
        </DialogHeader>
        <div className={"flex flex-col gap-2 " + (desktop ? "p-4 pb-2" : "px-4 pb-2")}>
          {!desktop && tabs}
          <label className="relative block">
            <span className="sr-only">Search sessions or commands</span>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-muted"
            >
              <SearchIcon />
            </span>
            <input
              id="session-switcher-search"
              name="q"
              ref={searchRef}
              type="search"
              // REASON: The field is uncontrolled, as elsewhere in this repo. The dialog unmounts on close, so each
              // opening starts with an empty field or the restored filter.
              defaultValue={initialQuery ?? ""}
              onInput={(e) => search(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                // REASON: With a `selectedKey`, the dialog's onKey handler acts on Enter. Enter during IME composition
                // only confirms the typed text.
                if (e.nativeEvent.isComposing || commands.length === 0 || selectedKey) return;
                e.preventDefault();
                void runCommand(commands[0]!.def);
              }}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={commands.length > 0}
              aria-controls={COMMAND_LIST_ID}
              aria-activedescendant={selectedCommand ? commandRowId(selectedCommand.id) : undefined}
              autoComplete="off"
              placeholder="Search sessions or commands"
              className="min-h-11 w-full rounded-lg border border-border bg-surface pr-3 pl-9 text-sm text-text-primary placeholder:text-text-muted focus:border-accent-collaboration focus:ring-2 focus:ring-accent-collaboration/25 focus:outline-none"
            />
          </label>
        </div>
        {stopError && (
          <p role="alert" data-stop-error="" className="px-4 pb-2 text-sm wrap-break-word text-orange">
            {stopError.text}
          </p>
        )}
        <div
          id="session-switcher-panel"
          role="tabpanel"
          aria-labelledby={tab === "needs" ? "session-switcher-tab-needs" : "session-switcher-tab-all"}
          // REASON: Dragging a text selection past the edge makes the browser scroll this panel and pull the list away.
          // A left press therefore holds the scroll position until release; scrolling by wheel, touch or keyboard is
          // meant to keep working.
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            const panel = e.currentTarget;
            // REASON: A press on the scrollbar or the padding targets the panel itself, and a hold would block dragging
            // the scrollbar.
            if (e.target === panel) return;
            // REASON: A new press can come before the last release was seen, so any earlier hold ends first.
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
          className={"min-h-0 flex-1 overflow-y-auto overscroll-contain " + (desktop ? "px-4 pt-2 pb-4" : "px-4 pt-1 pb-6")}
        >
          {commands.length > 0 && (
            <div className="mb-3" data-switcher-commands="">
              <ul role="listbox" id={COMMAND_LIST_ID} aria-label="Commands" className="flex flex-col gap-1">
                {commands.map(({ def, hit }) => (
                  <CommandRow
                    key={def.id}
                    def={def}
                    hit={hit}
                    target={commandTarget}
                    sheet={!desktop}
                    running={commandRun?.id === def.id && commandRun.state === "running"}
                    open={!!shownRun && shownRun.id === def.id && shownRun.state !== "running"}
                    selected={selectedCommand?.id === def.id}
                    onRun={runCommand}
                  />
                ))}
              </ul>
              {shownRun &&
                shownRun.state !== "running" &&
                (() => {
                  const def = commands.find((c) => c.def.id === shownRun.id)!.def;
                  return (
                    <CommandOutput
                      key={`${shownRun.id}-${shownRun.state}-${shownRun.ms ?? ""}`}
                      def={def}
                      run={shownRun}
                      sheet={!desktop}
                      onClear={() => {
                        dropCommandRun();
                        searchRef.current?.focus();
                      }}
                    />
                  );
                })()}
            </div>
          )}
          {body}
        </div>
        <p className="sr-only" aria-live="polite" data-card-announce="">
          {cardAnnounce}
        </p>
        <p className="sr-only" aria-live="polite" data-command-status="">
          {commandRun && commandRun.state !== "running"
            ? `${PALETTE_COMMANDS.find((c) => c.id === commandRun.id)?.desc ?? "Command"} ${commandRun.state === "done" ? "done" : "failed"}`
            : ""}
        </p>
        {desktop && (
          <p className="border-t border-border px-4 py-2 font-code text-xs text-text-muted" data-switcher-footer="">
            {selectedCommand ? "Enter run · " : ""}Alt{" "}
            <kbd className="inline-flex items-center justify-center rounded-sm border border-border bg-surface px-0.5 font-code text-[10px] leading-none text-text-muted">⌥</kbd>
            {selectedCommand
              ? "+←/→ select · Esc close"
              : "+←/→ select · Enter open · Tab move · Esc close"}
          </p>
        )}
      </div>
      {/* REASON: The desktop dialog is transformed, which would confine the confirm's fixed overlay to its box, so
          the confirm is a sibling. It comes later in the DOM at the same z-index, so it stacks on top and gets
          Escape first. */}
      <StopSessionConfirm
        name={confirming ? displayName(confirming.s) : null}
        viewing={confirming?.current}
        onConfirm={() => {
          const asked = confirming;
          setConfirming(null);
          if (asked) void stopSession(asked.s, asked.current);
        }}
        onCancel={() => setConfirming(null)}
      />
    </>
  );
}
