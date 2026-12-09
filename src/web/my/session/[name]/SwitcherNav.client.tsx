import React, { useEffect, useRef } from "react";
import PathTail from "../../sessions/PathTail.client";
import {
  displayName,
  hasOthers,
  neighbors,
  sessionHref,
  type CurrentRef,
  type ProjectSession,
} from "./project-sessions";
import { navigateTo } from "../../../../lib/web/app-shell";

/** Shortcut handlers must never fire while the user types. */
export function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable === true;
}

/** Default navigation: in place through the app shell when it is mounted,
 *  else a normal page load. Tests swap it out. */
export const navigate = { to: (href: string) => navigateTo(href) };

/**
 * Header prev/next group (`‹ i / N ›`) + desktop "Switch" button. Owns the
 * Alt+K (open) and Ctrl+← / Ctrl+→ (prev / next) shortcuts. Matching uses
 * `event.code` so the macOS Option-composed "˚" still triggers Alt+K.
 */
export default function SwitcherNav({
  list,
  cur,
  expanded,
  onOpen,
}: {
  list: ProjectSession[];
  cur: CurrentRef;
  expanded: boolean;
  onOpen: (opener?: HTMLElement | null) => void;
}) {
  const { index, prev, next } = neighbors(list, cur);
  const live = useRef({ prev, next, onOpen, expanded, can: hasOthers(list, cur) });
  live.current = { prev, next, onOpen, expanded, can: hasOthers(list, cur) };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const { prev: p, next: n, onOpen: open, expanded: overlayOpen, can } = live.current;
      if (!can) return;
      const altOnly = e.altKey && !e.ctrlKey && !e.metaKey;
      // Exact modifier: Ctrl+Shift/Alt/Cmd+Arrow belong to the browser/OS.
      // The open switcher uses Ctrl+←/→ to select cards (SessionSwitcher).
      const ctrlOnly = !overlayOpen && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
      if (altOnly && e.code === "KeyK") {
        e.preventDefault();
        open();
      } else if (ctrlOnly && e.code === "ArrowLeft" && p) {
        e.preventDefault();
        navigate.to(sessionHref(p));
      } else if (ctrlOnly && e.code === "ArrowRight" && n) {
        e.preventDefault();
        navigate.to(sessionHref(n));
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!prev || !next) return null;

  const iconBtn =
    "flex size-9 cursor-pointer items-center justify-center rounded-full text-text-muted hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none";
  return (
    <div className="flex shrink-0 items-center gap-2" data-switcher-nav="">
      <div
        role="group"
        aria-label="Same-project sessions"
        className="flex items-center rounded-full border border-border bg-surface"
      >
        <a
          href={sessionHref(prev)}
          aria-label={`Previous session: ${displayName(prev)}`}
          aria-keyshortcuts="Control+ArrowLeft"
          title={`Previous: ${displayName(prev)} (Ctrl+←)`}
          className={iconBtn}
        >
          <span aria-hidden="true">‹</span>
        </a>
        <span className="px-0.5 font-code text-xs text-text-muted tabular-nums" data-switcher-position="">
          {index >= 0 ? index + 1 : "–"} / {list.length}
        </span>
        <a
          href={sessionHref(next)}
          aria-label={`Next session: ${displayName(next)}`}
          aria-keyshortcuts="Control+ArrowRight"
          title={`Next: ${displayName(next)} (Ctrl+→)`}
          className={iconBtn}
        >
          <span aria-hidden="true">›</span>
        </a>
      </div>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={expanded}
        aria-controls="session-switcher"
        aria-keyshortcuts="Alt+K"
        data-switcher-switch=""
        onClick={(e) => onOpen(e.currentTarget)}
        className="hidden h-9 cursor-pointer items-center gap-2 rounded-full border border-border bg-surface px-3 text-sm text-text-primary hover:bg-border/30 focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:outline-none lg:flex"
      >
        Switch
        <kbd className="rounded-sm border border-border px-1 font-code text-[10px] text-text-muted">Alt K</kbd>
      </button>
    </div>
  );
}

/** `HERO · ⎇ branch · …/path-tail`; missing parts and separators omitted. */
export function ProjectLine({
  hero,
  branch,
  cwd,
}: {
  hero?: string | null;
  branch?: string | null;
  cwd?: string | null;
}) {
  const parts: React.ReactNode[] = [];
  if (hero) parts.push(<span key="hero" className="shrink-0">{hero}</span>);
  if (branch) parts.push(<span key="branch" className="shrink-0">⎇ {branch}</span>);
  if (cwd)
    parts.push(
      <PathTail key="cwd" path={cwd} className="min-w-0 flex-1 font-code text-xs text-text-muted" />,
    );
  return (
    <div
      className="mb-3 flex min-w-0 items-center gap-1 font-code text-xs text-text-muted"
      data-project-line=""
    >
      {parts.flatMap((p, i) =>
        i === 0 ? [p] : [<span key={`sep${i}`} aria-hidden="true" className="shrink-0">·</span>, p],
      )}
    </div>
  );
}
