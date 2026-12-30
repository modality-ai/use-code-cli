import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ShellInfo } from "../../../../lib/shells";
import { waitingFull, waitingSummary, type classifyWaiting } from "../../../../lib/needs-you/waiting-text";
import { formatElapsed } from "../../../../lib/web/elapsed";
import ShellOverlay from "./ShellOverlay";
import { useShownShells } from "./shell-status";
import { statusEmoji } from "./store";

const ENDED = {
  finished: { sign: "✓ done", spoken: "finished" },
  failed: { sign: "✕ failed", spoken: "failed" },
  stopped: { sign: "stopped", spoken: "stopped" },
  running: { sign: "", spoken: "" },
  unknown: { sign: "", spoken: "" },
};

const plural = (n: number) => `${n} shell${n === 1 ? "" : "s"}`;

/**
 * The session's status: text, or one button to the shell overlay while a shell
 * shows. The text stays the live region then, for screen readers only; the
 * button is not in it, or its time would be read every second.
 */
export default function ShellStatus({
  text,
  status,
  waiting,
  live,
  shells,
  ask,
  cwd,
  open,
  onOpenChange,
}: {
  text: string;
  status: string;
  waiting: ReturnType<typeof classifyWaiting> | null;
  /** Online and connected: a shell only runs, and is only known, then. */
  live: boolean;
  /** Null: no data, so just the text. */
  shells: ShellInfo[] | null;
  /** What the server is asked for. */
  ask: () => Record<string, string>;
  cwd: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [focused, setFocused] = useState(false);
  const { running, ended } = useShownShells(shells, open || focused);
  const stateRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const shown = live && (running.length > 0 || ended !== null);
  /** Never the message field on a touch screen: it opens the keyboard. */
  const focusElsewhere = () => {
    const chat = document.getElementById("chat-input");
    if (!window.matchMedia?.("(pointer: coarse)").matches) chat?.focus();
    if (document.activeElement !== chat) stateRef.current?.focus();
  };
  return (
    <>
      <span
        id="session-state"
        ref={stateRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        // The header has one line; hover keeps Claude Code's own words.
        title={waiting ? waitingFull(waiting) : undefined}
        data-waiting-kind={waiting ? waiting.kind : undefined}
        className={shown ? "sr-only" : "text-text-muted ml-auto text-xs whitespace-nowrap"}
      >
        {text}
      </span>
      {shown && (
        <StatusButton
          buttonRef={buttonRef}
          running={running}
          ended={ended}
          status={status}
          waiting={waiting}
          open={open}
          onOpen={() => onOpenChange(true)}
          onFocusChange={setFocused}
          onFocusLost={() => stateRef.current?.focus()}
        />
      )}
      {open &&
        createPortal(
          <ShellOverlay
            shells={shells}
            running={running}
            ended={ended}
            ask={ask}
            cwd={cwd}
            openerRef={buttonRef}
            returnFocus={focusElsewhere}
            onClose={() => onOpenChange(false)}
          />,
          document.body,
        )}
    </>
  );
}

function StatusButton({
  buttonRef,
  running,
  ended,
  status,
  waiting,
  open,
  onOpen,
  onFocusChange,
  onFocusLost,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  running: ShellInfo[];
  ended: ShellInfo | null;
  status: string;
  waiting: ReturnType<typeof classifyWaiting> | null;
  open: boolean;
  onOpen: () => void;
  onFocusChange: (focused: boolean) => void;
  onFocusLost: () => void;
}) {
  // A button that goes away with the focus on it sends no blur.
  useLayoutEffect(() => {
    const el = buttonRef.current;
    return () => {
      onFocusChange(false);
      if (el && document.activeElement === el) onFocusLost();
    };
  }, []);
  const idle = status === "idle" && running.length > 0;
  const news = waiting ? `waiting — ${waitingSummary(waiting)}` : idle ? "idle" : "";
  const over = running.length === 0 && ended ? ENDED[ended.state] : null;
  // Not on a waiting row: the reason needs the room.
  const only = running.length === 1 && !waiting ? running[0]! : null;
  return (
    <button
      ref={buttonRef}
      type="button"
      id="session-shells"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="shell-overlay"
      aria-label={
        (waiting ? `Session waiting: ${waitingSummary(waiting)}. ` : idle ? "Session idle. " : "") +
        (over ? `Shell ${over.spoken}` : `${plural(running.length)} running`) +
        ". Show details"
      }
      title={waiting ? waitingFull(waiting) : undefined}
      onClick={onOpen}
      onFocus={() => onFocusChange(true)}
      onBlur={() => onFocusChange(false)}
      className="relative ml-auto inline-flex h-8 min-w-11 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border border-border px-2 text-xs text-text-muted before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[''] hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
    >
      <span aria-hidden="true">{statusEmoji(waiting ? "waiting" : idle ? "idle" : "busy")}</span>
      {news && <span className="max-sm:hidden">{news} ·</span>}
      <span className={"font-semibold " + (ended?.state === "failed" && over ? "text-orange" : "text-text-primary")}>
        {over ? over.sign : plural(running.length)}
      </span>
      {only && (
        <span aria-hidden="true" className="tabular-nums">
          {formatElapsed((Date.now() - only.startedAt) / 1000)}
        </span>
      )}
      <span className="max-sm:hidden">· 🟢 online</span>
      <span aria-hidden="true">▴</span>
    </button>
  );
}
