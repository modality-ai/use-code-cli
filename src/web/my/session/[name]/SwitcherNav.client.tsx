import React, { useEffect, useRef } from "react";
import PathTail from "../../sessions/PathTail.client";
import {
  hasOthers,
  isSameSession,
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
 *  else a normal page load. Tests swap it out. A switch lands the new
 *  transcript at the bottom, so the shell is told not to reset the scroll to
 *  the top. */
export const navigate = {
  to: (href: string) => navigateTo(href, { restoreToBottom: true }),
};

/**
 * Headless session-switch shortcuts (no DOM; the visible way to switch is the
 * bottom chip strip and its "N ▴" button):
 *   Alt+K         open the switcher overlay (also with no other session: it
 *                 holds the command palette)
 *   Alt+← / →     previous / next same-project session (in place)
 *   Alt+1 … Alt+9 jump to the 1st … 9th session in the strip order
 *   Alt+0         jump to the 10th session
 * Never while typing (isEditableTarget). While the overlay is open it owns
 * Alt+←/→ for card selection (SessionSwitcher), so these stand down. Matching
 * uses `event.code` so the macOS Option-composed "˚" still triggers Alt+K.
 * The digit shortcuts use `event.code` too: on macOS Alt+1 produces "¡".
 */

/** Alt+1…Alt+9 → index 0…8, Alt+0 → index 9; null for any other key. */
export function digitShortcutIndex(code: string): number | null {
  if (code === "Digit0") return 9;
  if (/^Digit[1-9]$/.test(code)) return Number(code.slice(5)) - 1;
  return null;
}
export function useSwitcherShortcuts({
  list,
  cur,
  expanded,
  onOpen,
}: {
  list: ProjectSession[];
  cur: CurrentRef;
  expanded: boolean;
  onOpen: (opener?: HTMLElement | null) => void;
}): void {
  const { prev, next } = neighbors(list, cur);
  const live = useRef({ prev, next, onOpen, expanded, can: hasOthers(list, cur), list, cur });
  live.current = { prev, next, onOpen, expanded, can: hasOthers(list, cur), list, cur };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const { prev: p, next: n, onOpen: open, expanded: overlayOpen, can, list: sessions, cur: shown } = live.current;
      const altOnly = e.altKey && !e.ctrlKey && !e.metaKey;
      if (altOnly && e.code === "KeyK") {
        e.preventDefault();
        open();
        return;
      }
      if (!can) return;
      // Alt, not Ctrl: on macOS Ctrl+←/→ is Mission Control's "Move left a
      // space", so it rarely reaches the page. Exact modifier only: the other
      // modifier combinations belong to the browser/OS.
      const altArrowOnly = !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
      const digit = altOnly ? digitShortcutIndex(e.code) : null;
      if (digit != null) {
        const target = sessions[digit];
        if (target) {
          e.preventDefault();
          // A jump to the session already shown is a no-op (the shell would
          // otherwise remount the page and scroll the transcript to the top).
          if (!isSameSession(target, shown)) navigate.to(sessionHref(target));
        }
      } else if (altArrowOnly && e.code === "ArrowLeft" && p) {
        e.preventDefault();
        navigate.to(sessionHref(p));
      } else if (altArrowOnly && e.code === "ArrowRight" && n) {
        e.preventDefault();
        navigate.to(sessionHref(n));
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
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
