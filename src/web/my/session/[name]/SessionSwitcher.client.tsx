import React, { useEffect, useRef, useState } from "react";
import { SESSION_PEERS_TTL_MS } from "../../../../config/constants";
import { recognizePoSession } from "../../../../lib/po-session";
import { matchCommand, PALETTE_COMMANDS, subCommand, type PaletteCommandDef } from "../../../../lib/palette-commands";
import { navigateTo } from "../../../../lib/web/app-shell";
import IconLink from "../../../../lib/ui/atoms/IconLink";
import { ChatPlusIcon, TerminalIcon } from "../../../../lib/web/icons";
import Avatar from "./Avatar.client";
import { StopSessionConfirm } from "../../sessions/stop-confirm";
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
import { needsYou } from "../../../../lib/waiting-text";
import { middleTruncate } from "../../../../lib/web/middle-truncate";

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
 * T30: a command row's selection key. Session keys are ids or names (or
 * `#n`), never this prefix, so one `selectedKey` (and the snapshot that saves
 * it) holds either kind. `null` is the default: the first command row when one
 * matches, else nothing.
 */
const CMD_KEY = "$cmd:";
const commandKey = (id: string): string => CMD_KEY + id;
const commandIdOf = (key: string | null | undefined): string | null =>
  key?.startsWith(CMD_KEY) ? key.slice(CMD_KEY.length) : null;

/**
 * Alt+←/→ inside the open switcher: step the one selection through the
 * matched command rows, then the cards, in rendered order, wrapping at both
 * ends. Returns the key to select. With no selection, → lands on the first
 * item and ← on the last; the default (the first command row) counts as
 * selected. From a card's Stop button, it steps relative to that card.
 * T32: every step, onto a card or a row, puts focus in the filter. The card
 * links carry no href, so a card focus() never took in Chrome: focus stayed on
 * the Stop button it started from, and the next Enter opened the stop
 * confirmation for the wrong session. From the filter, Enter opens the ringed
 * card or runs the selected row (openSelectedRef).
 */
function stepSelection(dialog: HTMLElement, step: 1 | -1): string | null {
  const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-command-row]"));
  const cards = Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]"));
  const items = [...rows, ...cards];
  if (items.length === 0) return null;
  // The visible selection owns the position once one exists.
  const active = document.activeElement as HTMLElement | null;
  const from =
    dialog.querySelector<HTMLElement>("[data-session-card][data-card-selected]") ??
    active?.closest("[data-card-wrap]")?.querySelector<HTMLElement>("[data-session-card]") ??
    dialog.querySelector<HTMLElement>('[data-command-row][aria-selected="true"]') ??
    active;
  const at = from ? items.indexOf(from) : -1;
  const next = items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]!;
  next.scrollIntoView?.({ block: "nearest" });
  dialog.querySelector<HTMLElement>("#session-switcher-search")?.focus();
  const id = next.getAttribute("data-command-row");
  return id !== null ? commandKey(id) : next.getAttribute("data-session-card");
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

/** One run of a switcher command: its output stays under its row. */
export interface CommandRun {
  id: string;
  state: "running" | "done" | "error";
  /** The CLI's text on success, the error message on failure. */
  text: string;
  ms?: number;
}

/** "24ms" under a second, "1.3s" above. */
function formatRunTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const COMMAND_LIST_ID = "session-switcher-commands";
const commandRowId = (id: string) => `session-switcher-command-${id}`;

/**
 * The one-line row of a matched command: `$ use-code-cli session
 * <target> · Session info [Run ↵]`. The target is always the current session. On the sheet the label and the word "Run" give way to the command line.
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
  /** The overlay's one selection: false while a card is ringed. */
  selected: boolean;
  hit: [number, number] | null;
  target: string;
  sheet: boolean;
  running: boolean;
  /** Its output panel shows right under it (the row's bottom corners go square). */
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
      // One selection in the overlay: the row, unless a card is ringed.
      aria-selected={selected}
      aria-label={`${line}, ${def.desc}`}
      data-command-row={def.id}
      // Keep focus in the filter (the combobox owns the keyboard).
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
        {/* Overflow order: the prefix gives way first (down to 2ch); only
            then does the target truncate. A plain weighted flex-shrink still
            takes a subpixel from the target, enough to draw its ellipsis, so
            the sub-command + target group never shrinks and is capped at what
            the 2ch prefix leaves instead. */}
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

/** The output panel joined under its command row. */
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
  const barButton =
    "h-7 cursor-pointer rounded-md border border-border bg-surface px-2.5 font-code text-xs text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";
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
          // Success is column-aligned CLI output: scroll sideways, never wrap.
          // A failure is prose: wrap at words. Dark scrollbars in dark mode.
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

/** Last path segments for the title line ("…/git/use-code-cli"). */
function pathTail(path: string | null | undefined, segments = 2): string {
  const parts = String(path || "").split("/").filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length <= segments) return "/" + parts.join("/");
  return "…/" + parts.slice(-segments).join("/");
}

/**
 * Switch to a card's session: in place through the app shell (a plain page
 * load without it), landing at the bottom; the session already shown is a
 * no-op switch. Either way the overlay closes. Shared by a card click and by
 * Enter on a ringed card, so both go exactly the same way.
 */
function switchTo(s: ProjectSession, current: boolean, onClose?: () => void): void {
  if (!current) navigateTo(sessionHref(s), { restoreToBottom: true });
  onClose?.();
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
  compact = false,
}: {
  s: ProjectSession;
  /** Sheet layout: "Open terminal" is icon-only (its name stays in aria-label). */
  compact?: boolean;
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
  // Needs you + a use-code-cli pty job: answer it in its web terminal.
  const terminal = openTerminalHref(s);
  const look = cardLook({ current, waiting, po });
  // The current card's header: "Current" never shrinks or wraps; when the
  // header is too narrow, the ⌨ chip gives way first, then the PO chip (both
  // are still spoken by the link's aria-label, and PO stays in the violet
  // avatar and stripe). Thresholds are the measured widths: avatar 44 +
  // PO 25 + ⌨ 16 + "Current" 51 + 8px gaps; a 390px sheet card fits the PO
  // chip, a 320px one fits avatar + "Current" only.
  const poChipFit = current ? " hidden @min-[138px]:block" : "";
  const kbdChipFit = current ? " hidden @min-[164px]:block" : "";
  // The link covers the whole card; Stop is its sibling (a button inside <a>
  // is invalid nested-interactive HTML), laid over the reserved bottom padding
  // and after the link in DOM order, so Tab reaches it right after the card.
  return (
    // @container/card: with both buttons, "Open terminal" shows its label only
    // when the card is wide enough for it beside Stop (T33).
    <div className="@container/card relative h-full" data-card-wrap="">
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
          // Otherwise in place, the same navigation the strip chips and the
          // Alt+digit shortcuts use, dismissing the overlay with the click.
          switchTo(s, current, onClose);
        }}
        aria-current={current ? "page" : undefined}
        aria-label={sessionLabel(s, current, now, po)}
        title={needsOwnTerminal(s) ? NO_TERMINAL_TITLE : undefined}
        data-session-card={cardKey}
        data-card-selected={selected ? "" : undefined}
        data-card-name={name}
        className={
          // scroll-m-2: scrollIntoView keeps the selected ring + offset in view (T33).
          "flex h-full scroll-m-2 flex-col gap-1.5 rounded-lg p-3 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none " +
          (showStop || terminal ? "pb-12 " : "") +
          // T32: offset from the card, so a selected Current card (already a
          // 2px teal border on teal fill) still reads as selected.
          (selected ? "ring-2 ring-accent-collaboration ring-offset-2 ring-offset-surface " : "") +
          (po ? PO_STRIPE + " " : "") +
          look
        }
      >
        <div className="@container flex items-center gap-2" data-card-head="">
          <Avatar hero={s.hero} status={s.status} current={current} po={po} size="lg" />
          {po && (
            // Visual cue only: the link's aria-label already says "Product Owner".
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
            // Terminal-backed session. aria-hidden: sessionLabel() speaks
            // "(launched from a terminal)"; shrink-0: the name truncates first.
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
          {/* On overflow only the least important part - the short "ago" - may
              shrink; "Current" always stays whole. */}
          <span
            data-card-when=""
            className={
              "ml-auto font-code text-xs text-text-muted" + (current ? " shrink-0 whitespace-nowrap" : " min-w-0 truncate")
            }
          >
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
      {(showStop || terminal) && (
        // T33: one row over the reserved bottom padding, so the two buttons sit
        // side by side and can never overlap. The row itself takes no clicks:
        // a press between the buttons still reaches the card link beneath.
        // DOM (and Tab) order stays Stop, then Open terminal; Open terminal is
        // drawn on the left (order-first), Stop on the right (ml-auto).
        <div className="pointer-events-none absolute inset-x-3 bottom-3 flex items-end gap-2" data-card-actions="">
          {showStop && (
            // Same classes as the sessions page Stop button: the two look identical.
            <button
              type="button"
              data-card-stop=""
              className="pointer-events-auto ml-auto shrink-0 cursor-pointer whitespace-nowrap rounded-sm border border-border bg-surface px-3 py-1 text-text-primary hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
              onClick={(e) => {
                // Not inside the link, but never let a click reach card navigation.
                e.preventDefault();
                e.stopPropagation();
                // S5: focused first (Safari does not on click), so the confirm's
                // Cancel returns focus to this button.
                e.currentTarget.focus();
                onStop!(s);
              }}
              disabled={stopping}
              aria-label={"Stop session " + name}
              aria-busy={stopping}
            >
              {stopping ? "Stopping…" : "Stop"}
            </button>
          )}
          {terminal && (
            // A real link (new tab on a modified click), a sibling of the card
            // link like Stop, in the same bottom row.
            <a
              href={terminal}
              data-open-terminal=""
              aria-label={"Open terminal of " + name}
              title={"Open terminal of " + name}
              className={
                "pointer-events-auto order-first inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-sm border border-orange bg-surface text-sm text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
                (compact ? "w-10 px-0" : "px-2.5")
              }
            >
              <TerminalIcon className="h-4 w-4 shrink-0" />
              {/* Beside Stop, the label needs a card of 288px: "Open terminal"
                  (~136px) + gap + "Stopping…" (~101px) + the 12px insets. Below
                  that it is the icon (its name stays in aria-label and title). */}
              {!compact && <span className={showStop ? "hidden @min-[288px]/card:inline" : undefined}>Open terminal</span>}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/** The predefined commands the filter text matches, with the range to underline. */
function matchingCommands(query: string): { def: PaletteCommandDef; hit: [number, number] | null }[] {
  const out: { def: PaletteCommandDef; hit: [number, number] | null }[] = [];
  for (const def of PALETTE_COMMANDS) {
    const m = matchCommand(query, def);
    if (m) out.push({ def, hit: m.hit });
  }
  return out;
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
  initialQuery,
  initialSelectedKey,
  initialTab,
  stateRef,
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
  /**
   * A restore: the filter, ringed card and tab to open with,
   * read when the switcher opens. Absent: it opens fresh, as always.
   */
  initialQuery?: string;
  initialSelectedKey?: string | null;
  initialTab?: SwitcherTab;
  /** Kept current with what the open switcher shows (null while closed), for the page's snapshot. */
  stateRef?: React.MutableRefObject<SwitcherState | null>;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<SwitcherTab>("all");
  const [query, setQuery] = useState("");
  // The visibly selected card (Alt+←/→). Focus alone is invisible here:
  // programmatic focus() is not :focus-visible in Chrome.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  /** T32: the polite announcement of a card Alt+←/→ selected; never on open or typing. */
  const [cardAnnounce, setCardAnnounce] = useState("");
  /** Opens the ringed card's session or runs the selected command row; false when it is no longer rendered. */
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
  // Stop, as on the sessions page: one request at a time, and a successful
  // stop drops the card locally. `list` is a prop fed by peers the server
  // caches for SESSION_PEERS_TTL_MS, so the hide outlives that cache; if the
  // stop did not land, the session is still listed then and its card returns.
  const [stopping, setStopping] = useState<string | null>(null);
  // S5: a card's Stop asks first (the confirm stacks above this dialog).
  const [confirming, setConfirming] = useState<ProjectSession | null>(null);
  const [stopped, setStopped] = useState<ReadonlySet<string>>(() => new Set());
  const stopTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** Ends the panel's active selection-drag hold, if any. */
  const panelHoldRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopTimers.current.forEach(clearTimeout), []);
  // A hold outlives its press only until release; if the dialog unmounts
  // mid-drag (Escape), its window listeners must not stay behind.
  useEffect(() => () => panelHoldRef.current?.(), []);

  // A switcher command run. One at a time; a run still in flight
  // when the overlay closes is aborted and its late reply ignored.
  const [commandRun, setCommandRun] = useState<CommandRun | null>(null);
  const commandAbort = useRef<AbortController | null>(null);
  const dropCommandRun = () => {
    commandAbort.current?.abort();
    commandAbort.current = null;
    setCommandRun(null);
  };
  useEffect(() => () => commandAbort.current?.abort(), []);

  const stopSession = async (s: ProjectSession) => {
    const name = stopTarget(s);
    if (!name || stopping) return;
    setStopping(name);
    try {
      const r = await fetch("/my/api/session/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the confirm dialog calls this: the server log records it (S5).
        body: JSON.stringify({ name, confirmed: true }),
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
    // A restore reopens with the filter and the ring it was left with (the
    // ring is the one selection: Enter opens that card); else fresh.
    // A confirm never survives the overlay closing (it would reopen with it).
    setConfirming(null);
    const init = initialRef.current;
    const restoredKey = init.initialSelectedKey ?? null;
    setQuery(init.initialQuery ?? "");
    setSelectedKey(restoredKey);
    setCardAnnounce("");
    if (init.initialTab) setTab(init.initialTab);
    dropCommandRun();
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
      if (restoredKey) {
        const card = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>("[data-session-card]") ?? [],
        ).find((el) => el.getAttribute("data-session-card") === restoredKey);
        card?.scrollIntoView?.({ block: "nearest" });
      }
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
        const key = stepSelection(dialog, event.code === "ArrowRight" ? 1 : -1);
        setSelectedKey(key);
        // T32: a ringed card is not an option of the command listbox, so the
        // filter's activedescendant cannot name it; say it in a polite region.
        // A row needs none: activedescendant points at it.
        const card =
          key && commandIdOf(key) === null
            ? Array.from(dialog.querySelectorAll<HTMLElement>("[data-session-card]")).find(
                (el) => el.getAttribute("data-session-card") === key,
              )
            : undefined;
        setCardAnnounce(card ? (card.getAttribute("data-card-name") ?? "") + (card.hasAttribute("aria-current") ? ", current" : "") : "");
        return;
      }
      // Enter opens the ringed card, or runs the command row Alt+←/→ selected
      // (T30; the default row is the filter's own Enter): whether a command
      // matches or not, Alt still held or not. Only from the filter, the dialog itself or a
      // card: Enter on a real control (a tab, Stop, Copy) keeps its own job.
      if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing) {
        const key = selectedKeyRef.current;
        const dialog = dialogRef.current;
        if (!key || !dialog) return;
        const active = document.activeElement as HTMLElement | null;
        const fromHere =
          !active ||
          active === document.body ||
          active === dialog ||
          active === searchRef.current ||
          !!active.closest("[data-session-card]");
        if (!fromHere) return;
        if (openSelectedRef.current(key)) event.preventDefault();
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
      // The output belongs to this opening only.
      commandAbort.current?.abort();
      commandAbort.current = null;
      focusReturnTarget(previous, openerRef?.current)?.focus();
    };
  }, [open]);

  // The page snapshots this when it is left; written every render so a
  // navigation away reads what is on screen right now.
  if (stateRef) stateRef.current = open ? { query, selectedKey, tab } : null;

  if (!open) return null;

  // Stopped cards leave every count and the grid until the peers catch up.
  const shown = stopped.size ? list.filter((s) => !stopped.has(stopTarget(s))) : list;
  const needs = needsYouCount(shown);
  const rows = filterSessions(shown, tab, query);
  // One PO per project, resolved over the full list (a tab or search filter
  // must never move the marker to a different session).
  const poSession = recognizePoSession(shown, projectPo);
  const q = query.trim();
  // Commands run on the session being viewed, never on a ringed card.
  const currentSession = list.find((s) => isCurrent(s, cur));
  const commandTarget = (currentSession ? displayName(currentSession) : "") || cur.name || cur.sessionId || "";
  const commands = commandTarget ? matchingCommands(query) : [];
  const shownRun = commandRun && commands.some((c) => c.def.id === commandRun.id) ? commandRun : null;
  const runCommand = async (def: PaletteCommandDef) => {
    if (commandRun?.state === "running" || !commandTarget) return;
    // Running a command makes its row the one selection again.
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
    // Closed, cleared or replaced meanwhile: the late reply is dropped.
    if (controller.signal.aborted || commandAbort.current !== controller) return;
    commandAbort.current = null;
    setCommandRun(next);
  };
  // The one selection: a ringed card, else a command row (T30). A row key
  // whose command no longer matches falls back to the first row, like null.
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
  // A filter change re-renders a different card set: drop the stale ring.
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
    // The output stays only while its command still matches.
    if (commandRun && !matchingCommands(value).some((c) => c.def.id === commandRun.id)) dropCommandRun();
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
    // A matched command row alone is a result: no "No sessions match".
    body = commands.length > 0 ? null : (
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
                compact={!desktop}
                selected={key === selectedKey}
                cardKey={key}
                onStop={setConfirming}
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
        // "Open terminal" leaves the page from a card: that card is the one to
        // ring on the way back, whichever card the ring was on. Capture
        // phase, so the snapshot taken as the link navigates already has it.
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
              id="session-switcher-search"
              name="q"
              ref={searchRef}
              type="search"
              // Uncontrolled (repo convention): the dialog unmounts on close,
              // so each open starts with an empty field and query state; a
              // restore mounts it with the filter it was left with.
              defaultValue={initialQuery ?? ""}
              onInput={(e) => search(e.currentTarget.value)}
              onKeyDown={(e) => {
                // Enter runs the highlighted command row; with no row it does
                // nothing, as before. Not mid-IME composition.
                if (e.key !== "Enter" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                // A ringed card owns Enter: the switcher opens it.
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
      {/* A sibling after the dialog, never inside it: the desktop dialog is
          transformed, which would pin the confirm's fixed overlay to its box.
          Same z-50, later in the DOM, so it stacks on top; while open it owns
          the keyboard, so Escape closes it and not the switcher. */}
      <StopSessionConfirm
        name={confirming ? displayName(confirming) : null}
        onConfirm={() => {
          const s = confirming;
          setConfirming(null);
          if (s) void stopSession(s);
        }}
        onCancel={() => setConfirming(null)}
      />
    </>
  );
}
