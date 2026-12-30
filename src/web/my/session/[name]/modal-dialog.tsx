import React, { useEffect, useRef } from "react";

/**
 * What the session page's overlays share (the switcher, the shell overlay): a
 * centred dialog from 1024px, a bottom sheet below. Focus, Esc, Tab and the
 * scroll lock, the header, and the looks of its controls. A leaf module: the
 * overlays import it, never each other.
 */

// Roving tabs set tabIndex=-1 on the inactive tab: it must never be the
// trap's first/last element, or native Shift+Tab skips it and escapes.
const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

interface ModalOptions {
  dialogRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  /** The trigger that opened the dialog. */
  openerRef?: React.RefObject<HTMLElement | null>;
  /** Just after opening: put the focus where it belongs. */
  onOpen: () => void;
  /** Keys of this dialog's own, after Esc and before Tab. True: handled. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Focus on close when neither the element focused before nor the opener is left. */
  returnFocus: () => void;
}

/** Keyboard, focus and scroll lock of a modal, while `open`. */
export function useModalDialog(open: boolean, options: ModalOptions): void {
  const live = useRef(options);
  live.current = options;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const body = document.body;
    const prevOverflow = body.style.overflow;
    body.style.overflow = "hidden";
    const focusTimer = window.setTimeout(() => live.current.onOpen(), 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        live.current.onClose();
        return;
      }
      if (live.current.onKey?.(event)) return;
      if (event.key !== "Tab") return;
      const dialog = live.current.dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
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
      // The element focused at open time when it is a real, still-mounted
      // control; otherwise (a pointer open in Safari leaves <body> focused) the
      // opener.
      const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
        !!el && el !== document.body && el.isConnected;
      const back = [previous, live.current.openerRef?.current].find(usable);
      if (back) back.focus();
      else live.current.returnFocus();
    };
  }, [open]);
}

/** The dialog's box; `height` says how tall it may be, or is. */
export const dialogClass = (desktop: boolean, height: string): string =>
  desktop
    ? `fixed top-16 left-1/2 z-50 flex ${height} w-[min(720px,calc(100vw-2rem))] -translate-x-1/2 flex-col rounded-lg border border-border bg-surface text-text-primary shadow-md`
    : `fixed inset-x-0 bottom-0 z-50 flex ${height} flex-col rounded-t-[20px] border-t border-border bg-surface text-text-primary shadow-md`;

export const sheetPadding = (desktop: boolean): React.CSSProperties | undefined =>
  desktop ? undefined : { paddingBottom: "env(safe-area-inset-bottom, 0px)" };

// The header's 44px box: the tabs' frame, and on desktop Create session and Esc.
// Corner rule: inner corner = outer corner - border - gap (16 - 1 - 4 = 11px).
export const ctrlBox = "h-11 rounded-lg border border-border bg-surface";
export const ctrlButton =
  ctrlBox +
  " inline-flex shrink-0 cursor-pointer items-center justify-center text-text-muted transition-colors hover:bg-shell hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";

// Teal is the selected tab, grey is hover. The before: layer brings the click
// area to 44px. The sheet's ring is thinner: the switcher focuses a tab on open.
export const tabClass = (desktop: boolean, on: boolean): string =>
  "relative inline-flex h-full cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[calc(var(--radius-lg)-5px)] px-3 text-sm font-semibold transition-colors before:absolute before:inset-x-0 before:-inset-y-[5px] before:content-[''] focus-visible:outline-none focus-visible:ring-accent-collaboration " +
  (desktop ? "focus-visible:ring-2 " : "focus-visible:ring-1 ") +
  (on
    ? "bg-teal-soft text-text-primary inset-ring-1 inset-ring-teal-line"
    : "text-text-muted hover:bg-shell hover:text-text-primary");

/** Small button in an output box's bar. */
export const barButton =
  "h-7 cursor-pointer rounded-md border border-border bg-surface px-2.5 font-code text-xs text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";

/** The same with 44px to click. */
export const smallButton =
  "relative shrink-0 " + barButton + " before:absolute before:-inset-x-1 before:-inset-y-[9px] before:content-['']";

/** Last path segments for the title line ("…/git/use-code-cli"). */
function pathTail(path: string | null | undefined, segments = 2): string {
  const parts = String(path || "").split("/").filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length <= segments) return "/" + parts.join("/");
  return "…/" + parts.slice(-segments).join("/");
}

/** Title, folder, the dialog's own controls, then Esc (dialog) or Close (sheet). */
export function DialogHeader({
  desktop,
  titleId,
  title,
  cwd,
  detail,
  onClose,
  children,
}: {
  desktop: boolean;
  titleId: string;
  title: string;
  cwd?: string | null;
  /** Said after the folder, on the sheet only. */
  detail?: string;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  const tail = pathTail(cwd);
  const close = (
    <button
      type="button"
      onClick={onClose}
      aria-label="Close"
      className={
        desktop
          ? `${ctrlButton} min-w-11 px-2`
          : "min-h-11 min-w-11 cursor-pointer rounded-lg px-2 text-sm text-accent-collaboration hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none"
      }
    >
      {/* On desktop the label names the key that closes it. */}
      {desktop ? <kbd className="font-code text-xs leading-none">Esc</kbd> : "Close"}
    </button>
  );
  if (desktop)
    return (
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <h2 id={titleId} className="shrink-0 whitespace-nowrap font-display text-lg font-semibold">
          {title}
        </h2>
        {/* Only the path gives way: cut short first, gone under 96px. */}
        <div className="@container min-w-0 flex-1">
          <span className="hidden truncate font-code text-xs text-text-muted @min-[96px]:block" title={cwd || undefined}>
            {tail}
          </span>
        </div>
        {/* One 44px row. */}
        <div className="flex shrink-0 items-center gap-2">
          {children}
          {close}
        </div>
      </div>
    );
  return (
    <>
      <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-border" aria-hidden="true" />
      <div className="flex items-center gap-1 px-4 pt-2 pb-1">
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="truncate font-display text-lg font-semibold">
            {title}
          </h2>
          <p className="truncate font-code text-xs text-text-muted" title={cwd || undefined}>
            {[tail, detail].filter(Boolean).join(" · ")}
          </p>
        </div>
        {children}
        {close}
      </div>
    </>
  );
}
