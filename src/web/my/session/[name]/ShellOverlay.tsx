import React, { useEffect, useRef, useState } from "react";
import type { ShellInfo } from "../../../../lib/shells";
import { shouldFade } from "../../../../lib/web/should-fade";
import ShellPanel, { shellLabel, STATE_WORD, StateMark } from "./ShellPanel";
import { ctrlBox, dialogClass, DialogHeader, sheetPadding, tabClass, useModalDialog } from "./modal-dialog";
import { useMediaQuery } from "./project-sessions";
import { newLog, type OutputLog } from "./shell-output";

/** Shells often end together, but in several updates: how long their news is gathered. */
const GATHER_MS = 1_000;

const tabId = (id: string) => `shell-tab-${id}`;

/** The normal shells first, then the background ones; `running` is in start order. */
const inOrder = (running: ShellInfo[]) => [...running.filter((s) => !s.background), ...running.filter((s) => s.background)];

/** The normal shell if one runs, else the newest background one. */
const firstShown = (running: ShellInfo[]) => running.find((s) => !s.background) ?? running[running.length - 1];

/**
 * The overlay's shells: those it opened with stay, in their place, also after
 * they ended; new ones come last.
 */
function nextTabs(tabs: ShellInfo[], shells: ShellInfo[] | null, running: ShellInfo[]): ShellInfo[] {
  const next = tabs.map((tab) => {
    if (tab.state !== "running" || !shells) return tab;
    // Gone without a word: it does not run any more, and nobody knows more.
    return shells.find((s) => s.id === tab.id) ?? { ...tab, state: "stopped" as const };
  });
  next.push(...running.filter((s) => !tabs.some((tab) => tab.id === s.id)));
  return JSON.stringify(next) === JSON.stringify(tabs) ? tabs : next;
}

/** What a session's shells do, live. Mounted while open. */
export default function ShellOverlay({
  shells,
  running,
  ended,
  ask,
  cwd,
  openerRef,
  returnFocus,
  onClose,
}: {
  shells: ShellInfo[] | null;
  /** The shells the status counts. */
  running: ShellInfo[];
  /** Nothing runs: the one that ended last. */
  ended: ShellInfo | null;
  ask: () => Record<string, string>;
  cwd: string | null;
  openerRef: React.RefObject<HTMLElement | null>;
  returnFocus: () => void;
  onClose: () => void;
}) {
  const desktop = useMediaQuery("(min-width: 1024px)");
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [tabs, setTabs] = useState(() => (running.length > 0 ? inOrder(running) : ended ? [ended] : []));
  // Only the person changes it.
  const [chosen, setChosen] = useState(() => (firstShown(running) ?? ended)?.id);
  const [said, setSaid] = useState("");
  /** Ends not said yet. A text that replaces another at once would hide it from a screen reader. */
  const unsaid = useRef<string[]>([]);
  const sayTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Says it now, after the ends that still wait. */
  const say = (...texts: string[]) => {
    clearTimeout(sayTimer.current);
    sayTimer.current = undefined;
    setSaid([...unsaid.current.splice(0), ...texts].join(". "));
  };
  useEffect(() => () => clearTimeout(sayTimer.current), []);
  const logs = useRef(new Map<string, OutputLog>());
  const logOf = (id: string) => {
    if (!logs.current.has(id)) logs.current.set(id, newLog());
    return logs.current.get(id)!;
  };

  useEffect(() => {
    setTabs((prev) => nextTabs(prev, shells, running));
  }, [shells, running.map((s) => s.id).join()]);

  const known = useRef(new Map(tabs.map((s) => [s.id, s.state])));
  useEffect(() => {
    const news = tabs.filter((s) => s.state !== "running" && known.current.get(s.id) === "running");
    known.current = new Map(tabs.map((s) => [s.id, s.state]));
    if (news.length === 0) return;
    unsaid.current.push(
      ...news.map((s) => `${shellLabel(s)} ${STATE_WORD[s.state].toLowerCase()}` + (s.exitCode === undefined ? "" : `, exit ${s.exitCode}`)),
    );
    sayTimer.current ??= setTimeout(say, GATHER_MS);
  }, [tabs]);

  useModalDialog(true, {
    dialogRef,
    openerRef,
    returnFocus,
    onClose,
    onOpen: () => {
      const output = dialogRef.current?.querySelector<HTMLElement>("[data-shell-output]:not([hidden])");
      (output ?? dialogRef.current)?.focus({ preventScroll: true });
    },
  });

  const several = tabs.length > 1;
  const [fade, setFade] = useState("");
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const left = list.scrollLeft > 1;
      const right = shouldFade(list.scrollWidth, list.clientWidth, list.scrollLeft);
      setFade(
        left && right
          ? " [mask-image:linear-gradient(90deg,transparent,#000_15%,#000_85%,transparent)]"
          : left
            ? " [mask-image:linear-gradient(270deg,#000_85%,transparent)]"
            : right
              ? " [mask-image:linear-gradient(90deg,#000_85%,transparent)]"
              : "",
      );
    };
    list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    measure();
    list.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      list.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [several, tabs.length, chosen, desktop]);

  const shell = tabs.find((s) => s.id === chosen);
  if (!shell) return null;
  const step = (by: number) => {
    const next = tabs[(tabs.indexOf(shell) + by + tabs.length) % tabs.length]!;
    setChosen(next.id);
    document.getElementById(tabId(next.id))?.focus();
  };

  return (
    <>
      <div aria-hidden="true" data-shell-backdrop="" className="fixed inset-0 z-40 bg-black/40" onMouseDown={onClose} />
      <div
        ref={dialogRef}
        id="shell-overlay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shell-overlay-title"
        tabIndex={-1}
        className={dialogClass(desktop, desktop ? "h-[min(40rem,calc(100dvh-8rem))]" : "h-[85dvh]") + " focus:outline-none"}
        style={sheetPadding(desktop)}
        onKeyDown={(e) => {
          // The page's own "to the top" keys: here they are for the output.
          if (e.key === "Home" || (e.key === "ArrowUp" && (e.metaKey || e.ctrlKey))) e.stopPropagation();
        }}
      >
        <DialogHeader desktop={desktop} titleId="shell-overlay-title" title={several ? "Shells" : "Shell"} cwd={cwd} onClose={onClose} />
        <div className={"flex min-h-0 flex-1 flex-col gap-3 " + (desktop ? "p-4" : "px-4 pt-1 pb-4")}>
          {several && (
            <div className={`shrink-0 overflow-hidden p-1 ${ctrlBox}`}>
              <div
                ref={listRef}
                role="tablist"
                aria-label="Shells"
                className={"-my-1 flex h-[calc(100%+0.5rem)] gap-0.5 overflow-x-auto py-1 [scrollbar-width:none]" + fade}
                onKeyDown={(e) => {
                  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  step(e.key === "ArrowRight" ? 1 : -1);
                }}
              >
                {tabs.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    id={tabId(s.id)}
                    aria-selected={s === shell}
                    aria-controls="shell-panel"
                    aria-label={`${shellLabel(s)}, ${STATE_WORD[s.state].toLowerCase()}`}
                    tabIndex={s === shell ? 0 : -1}
                    className={tabClass(desktop, s === shell) + " max-w-48 shrink-0"}
                    onClick={() => setChosen(s.id)}
                  >
                    <StateMark state={s.state} />
                    <span className="truncate">{shellLabel(s)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div
            id="shell-panel"
            role={several ? "tabpanel" : undefined}
            aria-labelledby={several ? tabId(shell.id) : undefined}
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <ShellPanel
              key={shell.id}
              shell={shell}
              log={logOf(shell.id)}
              ask={ask}
              desktop={desktop}
              dialogRef={dialogRef}
              announce={say}
              onEnd={(end) => setTabs((prev) => prev.map((s) => (s.id === end.id ? end : s)))}
            />
          </div>
        </div>
        <p className="sr-only" aria-live="polite" data-shell-announce="">
          {said}
        </p>
        {desktop && (
          <p className="border-t border-border px-4 py-2 font-code text-xs text-text-muted">
            {several && "Tab, ←/→ other shell · "}End newest output · Esc close
          </p>
        )}
      </div>
    </>
  );
}
