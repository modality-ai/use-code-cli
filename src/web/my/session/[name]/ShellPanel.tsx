import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ShellInfo, ShellState } from "../../../../lib/shells";
import { formatElapsed } from "../../../../lib/web/elapsed";
import { smallButton } from "./modal-dialog";
import { useNow } from "./project-sessions";
import StopButton from "./ShellStop";
import { useShellOutput, type OutputLog } from "./shell-output";

/** How a shell is called: what it is for, else its command. */
export const shellLabel = (s: ShellInfo): string => s.description?.trim() || s.command.trim().slice(0, 80);

export const STATE_WORD: Record<ShellState, string> = {
  running: "Running",
  finished: "Finished",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Not known whether it still runs: it can no longer be followed after /clear.",
};

export function StateMark({ state }: { state: ShellState }) {
  if (state === "running")
    return (
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full bg-accent-collaboration animate-pulse motion-reduce:animate-none"
      />
    );
  const [sign, colour] =
    state === "finished"
      ? ["✓", "text-accent-collaboration"]
      : state === "failed"
        ? ["✕", "text-orange"]
        : state === "unknown"
          ? ["?", "text-text-muted"]
          : // The variation selector keeps it a text sign, in the text's colour.
          ["⏹\uFE0E", "text-text-muted"];
  return (
    <span aria-hidden="true" className={`shrink-0 ${colour}`}>
      {sign}
    </span>
  );
}

function CopyButton({ text, what, announce, className = "" }: { text: () => string; what: string; announce: (text: string) => void; className?: string }) {
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : `Copy ${what}`}
      className={smallButton + className}
      onClick={() => {
        void navigator.clipboard?.writeText(text()).then(
          () => {
            setCopied((n) => n + 1);
            announce("Copied");
          },
          () => {},
        );
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function Command({ command, announce }: { command: string; announce: (text: string) => void }) {
  const ref = useRef<HTMLElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || all) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [all]);
  return (
    <div className="flex shrink-0 items-start gap-2 rounded-lg border border-border bg-paper py-2 pr-2 pl-3">
      <code
        ref={ref}
        className={
          "min-w-0 flex-1 self-center font-code text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] " +
          (all ? "max-h-40 overflow-auto" : "line-clamp-3")
        }
      >
        <span aria-hidden="true" className="text-text-muted select-none">
          ${" "}
        </span>
        {command}
      </code>
      {long && (
        <button type="button" aria-expanded={all} className={smallButton} onClick={() => setAll(!all)}>
          {all ? "Less" : "All"}
        </button>
      )}
      <CopyButton text={() => command} what="command" announce={announce} />
    </div>
  );
}

function StateLine({ shell, desktop, lostAt, children }: { shell: ShellInfo; desktop: boolean; lostAt: number | null; children?: React.ReactNode }) {
  const now = useNow(1_000);
  const running = shell.state === "running";
  const until = running ? (lostAt ?? now) : shell.endedAt;
  const unknown = shell.state === "unknown";
  const facts = [
    !running && shell.exitCode !== undefined && `exit ${shell.exitCode}`,
    until && formatElapsed((until - shell.startedAt) / 1000),
    shell.background && !unknown && (running && desktop ? "Background, goes on after the turn ends" : "Background"),
  ].filter(Boolean);
  const colour =
    shell.state === "failed" ? "text-orange" : shell.state === "finished" ? "text-accent-collaboration" : "text-text-primary";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 text-xs text-text-muted" data-shell-state={shell.state}>
      <StateMark state={shell.state} />
      <span className={`font-semibold ${colour}`}>{STATE_WORD[shell.state]}</span>
      {facts.map((fact, i) => (
        <React.Fragment key={i}>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{fact}</span>
        </React.Fragment>
      ))}
      {children}
    </div>
  );
}

/** One shell: its command, its state and its output. Mounted per shell (key). */
export default function ShellPanel({
  shell,
  log,
  ask,
  desktop,
  dialogRef,
  announce,
  onEnd,
}: {
  shell: ShellInfo;
  log: OutputLog;
  ask: () => Record<string, string>;
  desktop: boolean;
  dialogRef: React.RefObject<HTMLElement | null>;
  announce: (text: string) => void;
  onEnd: (shell: ShellInfo) => void;
}) {
  const { boxRef, look, toEnd } = useShellOutput({ shell, log, ask, announce, onEnd });
  const hasText = log.text !== "";
  // The dialog has the focus until there is something to scroll.
  useLayoutEffect(() => {
    if (hasText && document.activeElement === dialogRef.current) boxRef.current?.focus({ preventScroll: true });
  }, [hasText]);
  const running = shell.state === "running";
  const message = hasText || shell.state === "unknown"
    ? null
    : log.state === "unreadable"
      ? running
        ? "The live output cannot be read for this command. Its result will be in the conversation when it ends."
        : "The output cannot be read for this command. Its result is in the conversation."
      : log.state === "ended"
        ? `${shell.state === "finished" ? "Finished" : "Ended"} without output.`
        : log.state === "live"
          ? "No output yet. Some commands print only at the end."
          : null;
  return (
    <>
      {shell.description?.trim() && (
        <p className="shrink-0 text-sm font-semibold wrap-break-word">{shell.description.trim()}</p>
      )}
      <Command command={shell.command} announce={announce} />
      <StateLine shell={shell} desktop={desktop} lostAt={log.lostAt}>
        {running && (
          <StopButton
            id={shell.id}
            label={shellLabel(shell)}
            background={shell.background}
            stopping={shell.stopping}
            left={shell.left}
            ask={ask}
            announce={announce}
            onFocusLost={() => (log.text !== "" ? boxRef : dialogRef).current?.focus({ preventScroll: true })}
          />
        )}
      </StateLine>
      {/* The output's focus ring is drawn here: on the output itself its scrollbar would cover it. */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-paper has-[[data-shell-output]:focus-visible]:ring-2 has-[[data-shell-output]:focus-visible]:ring-accent-collaboration">
        <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border px-3 text-xs text-text-muted">
          <span>Output</span>
          {log.lostAt !== null && <span className="text-orange">Reconnecting… this may be old</span>}
          {hasText && <CopyButton text={() => log.text} what="output" announce={announce} className=" ml-auto" />}
        </div>
        {hasText && log.cut && (
          <p className="shrink-0 border-b border-border px-3 py-1 text-xs text-text-muted">
            Only the last part is shown. Earlier output was left out.
          </p>
        )}
        {message && <p className="px-3 py-2.5 text-sm text-text-muted">{message}</p>}
        {/* Its text is painted by useShellOutput: React never renders it. */}
        <div
          ref={boxRef}
          role="region"
          aria-label={`Output of ${shellLabel(shell)}`}
          data-shell-output=""
          hidden={!hasText}
          tabIndex={hasText ? 0 : -1}
          onScroll={look}
          className="min-h-0 flex-1 overflow-auto overscroll-contain rounded-b-lg px-3 py-2.5 font-code text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary focus-visible:outline-none dark:[color-scheme:dark]"
        />
        {hasText && !log.follow && (
          <button
            type="button"
            onClick={toEnd}
            className="absolute bottom-3 left-1/2 inline-flex h-11 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-4 text-sm font-semibold text-text-primary shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration"
          >
            <span aria-hidden="true">↓</span> Newest output
          </button>
        )}
      </div>
    </>
  );
}
