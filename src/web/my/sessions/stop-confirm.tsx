/**
 * REASON: This is a plain module, not a .client one, because the sessions page and the session switcher both import it
 * and .client modules must not import each other. It also keeps SessionsApp under the build's auto-split size.
 */
import React, { useEffect, useRef } from "react";
import ConfirmDialog from "../schedule/ConfirmDialog";

/**
 * REASON: Only one stop runs at a time. A confirm dialog can stay open while another stop starts, so confirming it then
 * shows this message instead of doing nothing.
 */
export const STOP_BUSY = "another stop is still running";

/** REASON: The error shows in the session's own row, because at the top of a long list it would be out of sight. */
export function StopFailed({ text, ready }: { text: string; ready: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    // REASON: Stop buttons are disabled during a stop, which drops the focus, so it returns to this row's button once
    // they are `ready`. Focus on any other control means the user has moved on; focus on another Stop button was only
    // left behind.
    const active = document.activeElement;
    const button = 'button[aria-label^="Stop session"]';
    if (!ready || (active && active !== document.body && !active.matches(button))) return;
    ref.current?.closest('[role="listitem"]')?.querySelector<HTMLElement>(button)?.focus();
  }, [ready]);
  return (
    <p ref={ref} role="alert" data-stop-error="" title={text} className="mt-auto line-clamp-3 text-sm wrap-break-word text-orange">
      {text}
    </p>
  );
}

/**
 * INFO: After a stop ends and its row is gone, focus goes to Stop in the next remaining row, else the nearest one
 * before it, else the page's last "Create session" link.
 */
export function useFocusAfterStop(stopping: string | null, rows: { sessionId?: string; name?: string }[]) {
  const keys = rows.map((s) => String(s?.sessionId || s?.name || "").trim());
  const ran = useRef<{ key: string; keys: string[] } | null>(null);
  useEffect(() => {
    const was = ran.current;
    ran.current = stopping ? { key: stopping, keys } : null;
    if (stopping || !was || keys.includes(was.key)) return;
    // REASON: The disabled Stop button leaves the focus on <body>. Focus anywhere else was put there by the user or by
    // StopFailed, so it is left alone.
    if (document.activeElement && document.activeElement !== document.body) return;
    const at = was.keys.indexOf(was.key);
    const near = [...was.keys.slice(at + 1), ...was.keys.slice(0, Math.max(at, 0)).reverse()].find((k) => keys.includes(k));
    const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
    const stop = near === undefined ? undefined : all('[role="listitem"] button[aria-label^="Stop session"]')[keys.indexOf(near)];
    (stop ?? all('a[href="/my/projects?from=session-create"]').at(-1))?.focus();
  }, [stopping]);
}

/**
 * REASON: One stray click on Stop would end a live Claude session, so the user must confirm first. ConfirmDialog
 * focuses Cancel, so a stray Enter or a second tap stops nothing.
 */
export function StopSessionConfirm({
  name,
  viewing = false,
  onConfirm,
  onCancel,
}: {
  name: string | null;
  /** INFO: True when the session is the one whose page is open, which the message then says first. */
  viewing?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      open={name !== null}
      title={`Stop session ${name ?? ""}?`}
      // REASON: Claude Code saves nothing before a session's first message, and `--resume` then answers "No
      // conversation found". The message therefore promises a resume only if the session has messages.
      message={
        viewing
          ? "This is the session you are viewing. Its Claude process ends and this page goes offline. If it has any messages, you can resume it later."
          : "Its Claude process ends. If it has any messages, you can resume it later."
      }
      confirmLabel="Stop session"
      danger
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
