import { useEffect, useRef, useState } from "react";
import type { ShellInfo } from "../../../../lib/shells";

/** Which shells the status shows, and when. */

/** Shorter commands never show: the status would flicker. */
const SHOW_AFTER_MS = 1_000;
/** How long the status says how the last shell ended. */
const ENDED_MS = 5_000;

interface ShownShells {
  /** Running for a second or more, in start order. */
  running: ShellInfo[];
  /** The one that ended last, for ENDED_MS, or until another shell shows. */
  ended: ShellInfo | null;
}

/**
 * `shells` null: no data. While `held` (the button has the focus, or the
 * overlay is open) the ended shell stays.
 */
export function useShownShells(shells: ShellInfo[] | null, held: boolean): ShownShells {
  const [ended, setEnded] = useState<ShellInfo | null>(null);
  const [, tick] = useState(0);
  // When this page first saw a shell. A clock behind the server's would hide a
  // running one for too long.
  const seen = useRef(new Map<string, { at: number; ended: boolean }>());
  const now = Date.now();
  const ranFor = (s: ShellInfo) => (s.endedAt ?? now) - Math.min(s.startedAt, seen.current.get(s.id)?.at ?? now);
  const live = (shells ?? []).filter((s) => s.state === "running");
  const running = live.filter((s) => ranFor(s) >= SHOW_AFTER_MS).sort((a, b) => a.startedAt - b.startedAt);

  // While rendering, not in an effect: in between, neither would show, and the
  // button would go away with the focus on it.
  const [taken, setTaken] = useState<ShellInfo[] | null>(null);
  if (shells !== taken) {
    setTaken(shells);
    let last: ShellInfo | null = null;
    for (const s of shells ?? []) {
      if (s.state === "unknown") continue;
      const known = seen.current.get(s.id);
      const over = s.state !== "running";
      seen.current.set(s.id, { at: known?.at ?? now, ended: over });
      if (!over || known?.ended) continue;
      // It ended before this page saw it: only news if that was just now.
      if (!known && now - (s.endedAt ?? now) >= ENDED_MS) continue;
      if ((s.endedAt ?? now) - s.startedAt < SHOW_AFTER_MS) continue;
      if (!last || (s.endedAt ?? now) >= (last.endedAt ?? now)) last = s;
    }
    if (last) setEnded(last);
  }

  const runs = running.length > 0;
  useEffect(() => {
    if (runs) setEnded(null);
  }, [runs, ended]);
  useEffect(() => {
    if (!ended || held) return;
    const timer = setTimeout(() => setEnded(null), ENDED_MS);
    return () => clearTimeout(timer);
  }, [ended, held]);

  // The next moment something changes: a shell turns a second old, or the
  // shown time does.
  const waits = live.map((s) => {
    const ran = ranFor(s);
    return ran < SHOW_AFTER_MS ? SHOW_AFTER_MS - ran : 1_000 - (ran % 1_000);
  });
  useEffect(() => {
    if (waits.length === 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(...waits));
    return () => clearTimeout(timer);
  });

  return { running, ended };
}
