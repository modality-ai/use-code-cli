import React, { useEffect, useRef } from "react";
import ConfirmDialog from "../schedule/ConfirmDialog";

/** One stop at a time. A confirm left open while another stop started ends in this, not in silence. */
export const STOP_BUSY = "another stop is still running";

/**
 * Why a Stop failed, in its own row: at the top of a long list it would be out
 * of sight. The Stop button was disabled while the request ran, which dropped
 * the focus; once the buttons are `ready` again it goes back there, unless the
 * person has moved on. Another Stop button is not that: all were disabled, so
 * a focus still on one was only left behind.
 */
export function StopFailed({ text, ready }: { text: string; ready: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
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
 * The sessions page once a stop is over and its row is gone, by the answer or
 * by the live list: focus goes to Stop in the next row, else the previous one,
 * else the page's last "Create session" link (the empty page's own). Only from
 * <body>, where the disabled button dropped it: anywhere else the person, or
 * StopFailed, put it there.
 */
export function useFocusAfterStop(stopping: string | null, rows: { sessionId?: string; name?: string }[]) {
  const keys = rows.map((s) => String(s?.sessionId || s?.name || "").trim());
  const ran = useRef<{ key: string; keys: string[] } | null>(null);
  useEffect(() => {
    const was = ran.current;
    ran.current = stopping ? { key: stopping, keys } : null;
    if (stopping || !was || keys.includes(was.key)) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const at = was.keys.indexOf(was.key);
    const near = [...was.keys.slice(at + 1), ...was.keys.slice(0, Math.max(at, 0)).reverse()].find((k) => keys.includes(k));
    const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
    const stop = near === undefined ? undefined : all('[role="listitem"] button[aria-label^="Stop session"]')[keys.indexOf(near)];
    (stop ?? all('a[href="/my/projects?from=session-create"]').at(-1))?.focus();
  }, [stopping]);
}

/**
 * S5: "Stop session" asks first, on the sessions page and in the session
 * switcher. A single click used to stop a live Claude session straight away;
 * synthetic clicks in live checks landed on it and ended real sessions (S4).
 * Focus starts on Cancel (ConfirmDialog), so a stray Enter or a second tap
 * never confirms; Cancel, Escape and the backdrop stop nothing.
 *
 * A leaf, not a .client module: both callers import it without importing each
 * other (no cross-.client imports), and it keeps SessionsApp under the
 * auto-split size threshold.
 */
export function StopSessionConfirm({
  name,
  viewing = false,
  onConfirm,
  onCancel,
}: {
  name: string | null;
  /** The session of the page it is asked on: said first. */
  viewing?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      open={name !== null}
      title={`Stop session ${name ?? ""}?`}
      // Claude Code saves nothing before the first message: `--resume` then
      // answers "No conversation found".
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
