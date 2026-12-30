import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import type { ShellInfo, ShellOutputMessage } from "../../../../lib/shells";
import { connectSseStream } from "../../sse-stream";

/** One shell's output: its text, how it is painted, and whether the view follows its end. */

export interface OutputLog {
  text: string;
  /** Earlier output was left out. */
  cut: boolean;
  state: "loading" | "live" | "ended" | "unreadable";
  /** Since when the connection is lost: the text may be old, and the time stops. */
  lostAt: number | null;
  /** Where the view was left, for when its tab is chosen again. */
  top: number;
  follow: boolean;
}

export const newLog = (): OutputLog => ({ text: "", cut: false, state: "loading", lostAt: null, top: 0, follow: true });

/** Within this many pixels the view is at the end. */
const AT_END_PX = 24;
/** Painted in blocks of whole lines, so an append lays out one of them, not all. */
const BLOCK_CHARS = 16_000;
/** A long-running command: past the first, only the newest of the second stay. */
const MAX_CHARS = 1_000_000;
const TRIM_CHARS = 500_000;

/**
 * How a fresh copy of the output continues the text shown: keep that many
 * characters and add the rest. Every reconnect sends such a copy, and the text
 * must not jump under someone who scrolled up. A `cut` copy starts later than
 * the shown text does, so its start is looked up in it.
 */
export function joinOutput(shown: string, copy: string, cut: boolean): { keep: number; add: string } {
  if (cut && !copy.startsWith(shown)) {
    const at = shown.indexOf(copy.slice(0, 200));
    if (at > 0 && copy.startsWith(shown.slice(at))) return { keep: shown.length, add: copy.slice(shown.length - at) };
  }
  let same = 0;
  const max = Math.min(shown.length, copy.length);
  while (same < max && shown.charCodeAt(same) === copy.charCodeAt(same)) same++;
  return { keep: same, add: copy.slice(same) };
}

/** The transcript's result after the live text: what the text lacks of it, or all of it. */
export function joinResult(shown: string, result: string): { keep: number; add: string } {
  const end = shown.trimEnd();
  if (!end) return { keep: 0, add: result };
  const tail = end.slice(-200);
  const at = result.lastIndexOf(tail);
  return at < 0 ? { keep: 0, add: result } : { keep: end.length, add: result.slice(at + tail.length) };
}

/** Keep `keep` of the painted text's `length` characters and add `add`. */
function paint(box: HTMLElement, length: number, keep: number, add: string): void {
  while (length > keep) {
    const text = box.lastChild!.firstChild as Text;
    const over = Math.min(length - keep, text.length);
    if (over === text.length) box.lastChild!.remove();
    else text.deleteData(text.length - over, over);
    length -= over;
  }
  let rest = add;
  while (rest) {
    let text = (box.lastChild?.firstChild ?? null) as Text | null;
    if (!text || (text.length >= BLOCK_CHARS && text.data.endsWith("\n"))) {
      text = box.ownerDocument.createTextNode("");
      box.appendChild(box.ownerDocument.createElement("div")).appendChild(text);
    }
    const line = rest.indexOf("\n", Math.max(0, BLOCK_CHARS - text.length));
    const take = line < 0 ? rest.length : line + 1;
    text.appendData(rest.slice(0, take));
    rest = rest.slice(take);
  }
}

export function useShellOutput({
  shell,
  log,
  ask,
  announce,
  onEnd,
}: {
  shell: ShellInfo;
  /** Kept by the overlay, one per shell. */
  log: OutputLog;
  /** The session, as the query's `name` and `process`. */
  ask: () => Record<string, string>;
  announce: (text: string) => void;
  onEnd: (shell: ShellInfo) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [, show] = useReducer((n: number) => n + 1, 0);
  const live = useRef({ ask, announce, onEnd });
  live.current = { ask, announce, onEnd };

  const stick = () => {
    const box = boxRef.current;
    if (!box) return;
    if (log.follow) box.scrollTop = box.scrollHeight;
    log.top = box.scrollTop;
  };
  /** Take note of where the person scrolled to; also just before the text grows. */
  const look = () => {
    const box = boxRef.current;
    if (!box) return;
    const left = box.scrollHeight - box.clientHeight - box.scrollTop;
    // A finger's bounce at the end moves up too: at the end counts first.
    const moved = box.scrollTop - log.top;
    const follow = left <= 1 || (moved === 0 ? log.follow : moved > 0 && (left <= AT_END_PX || log.follow));
    log.top = box.scrollTop;
    if (follow === log.follow) return;
    log.follow = follow;
    show();
  };
  const toEnd = () => {
    log.follow = true;
    stick();
    boxRef.current?.focus({ preventScroll: true });
    show();
  };

  const change = ({ keep, add }: { keep: number; add: string }) => {
    const box = boxRef.current;
    if (!box) return;
    look();
    paint(box, log.text.length, keep, add);
    log.text = (keep === log.text.length ? log.text : log.text.slice(0, keep)) + add;
    // Only at the end: the lines someone reads never move.
    if (log.follow && log.text.length > MAX_CHARS) {
      while (box.childNodes.length > 1 && log.text.length > TRIM_CHARS) {
        log.text = log.text.slice(box.firstChild!.textContent!.length);
        box.firstChild!.remove();
      }
      log.cut = true;
    }
    stick();
  };

  // A tab chosen again: its text, where it was left.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    paint(box, 0, 0, log.text);
    if (log.follow) stick();
    else box.scrollTop = log.top;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => log.follow && stick());
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // "Cannot be read" may be over once its state changes: ask again.
  const asked = `${shell.state} ${shell.readable}`;
  const askedRef = useRef(asked);
  const [attempt, askAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (askedRef.current !== asked && log.state === "unreadable") askAgain();
    askedRef.current = asked;
  }, [asked]);

  useEffect(() => {
    if (log.state === "ended") return;
    // Read again for every connection: a /clear changes who is asked.
    const url = () => `/my/api/session/shell?${new URLSearchParams({ ...live.current.ask(), id: shell.id })}`;
    const over = (state: "ended" | "unreadable") => {
      log.state = state;
      log.lostAt = null;
      close();
      show();
    };
    const close = connectSseStream(url(), {
      onMessage: (data) => {
        const m = data as ShellOutputMessage;
        if (m.type === "unreadable") return over("unreadable");
        if (m.type === "end") {
          if (m.result !== undefined) change(joinResult(log.text, m.result));
          over("ended");
          live.current.onEnd(m.shell);
          return;
        }
        if (m.type !== "output") return;
        const before = `${log.state} ${log.cut} ${!log.text}`;
        if (m.reset) {
          const join = joinOutput(log.text, m.text, m.cut);
          if (join.keep === 0) log.cut = m.cut;
          change(join);
        } else {
          if (m.cut) log.cut = true;
          // `back`: a progress bar wrote over the end of its line.
          change({ keep: Math.max(0, log.text.length - (m.back ?? 0)), add: m.text });
        }
        log.state = "live";
        if (log.lostAt !== null) {
          log.lostAt = null;
          live.current.announce("Connected again");
          show();
        } else if (before !== `${log.state} ${log.cut} ${!log.text}`) show();
      },
      onDisconnect: () => {
        if (log.lostAt !== null) return;
        log.lostAt = Date.now();
        live.current.announce("Reconnecting");
        show();
      },
      onNoContent: () => over("unreadable"),
      onHttpError: () => over("unreadable"),
    }, {}, url);
    return close;
  }, [attempt]);

  // The first line or a notice changes the room for the text.
  useLayoutEffect(() => {
    if (log.follow) stick();
  }, [!log.text, log.cut]);

  return { boxRef, look, toEnd };
}
