import React, { useEffect, useState } from "react";
import {
  classifyWaiting,
  waitingFull,
  waitingSummary,
  type IndicatorPhase,
} from "../../../../lib/waiting-text";
import { useNow } from "./project-sessions";

/** Compact elapsed time: "0s", "12s", "1m 5s", "1h 2m". */
export function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m}m ${rest}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

/**
 * Coarse time buckets for screen readers: the live region must not announce
 * every tick. Changes at 0s/30s, then once per minute, and once per minute with
 * the hour and its minute remainder after that ("1h 5m"), so the announcement
 * keeps matching the visible time for the whole run.
 */
export function announceElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  if (s < 60) return `${Math.floor(s / 30) * 30}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

/** Live elapsed-seconds counter that only runs while `active`. */
function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) return;
    setSeconds(0);
    const startedAt = Date.now();
    const id = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [active]);
  return active ? seconds : 0;
}

/**
 * One-line session indicator: pulsing dots, a phase label, and the elapsed
 * time. The visible content is aria-hidden; a visually hidden node inside the
 * status region carries the (coarse) announcement.
 */
export default function RunningIndicator({
  phase: workPhase = "busy",
  unconfirmed = false,
  reason,
  updatedAt,
  error,
  className = "",
}: {
  phase?: IndicatorPhase;
  /** With phase "stopped": the stop was sent, but nobody saw the turn end. */
  unconfirmed?: boolean;
  reason?: string | null;
  /** When the session file last changed, so an old reason can be marked. */
  updatedAt?: number | string | null;
  /** An error to say instead of the running line (a send/interrupt failure): the
   *  indicator is the one place chat feedback lives, so it is not hidden. */
  error?: string | null;
  className?: string;
}) {
  const phase: IndicatorPhase | "error" = error ? "error" : workPhase;
  // A stopped turn is not running: no ticking counter at all (it would also
  // keep the interval alive for nothing).
  const stopped = phase === "stopped";
  const seconds = useElapsedSeconds(!stopped);
  const elapsed = formatElapsed(seconds);
  // null on the server and on first paint, so the marker never breaks hydration.
  const now = useNow();
  const waiting = classifyWaiting({ waitingFor: reason, updatedAt, now });
  const visible =
    phase === "error"
      ? `⚠ ${error}`
      : stopped
        ? unconfirmed
          ? "stop not confirmed"
          : "turn stopped"
        : phase === "waiting"
          ? waitingSummary(waiting)
          : "Running";
  // Screen readers and the tooltip get the full reason, never the truncated line.
  const full = waiting.raw;
  const spoken =
    phase === "error" || stopped ? visible : phase === "waiting" ? waitingFull(waiting) : visible;
  // An error or a stopped turn is not a run: no elapsed time, and no dots
  // pretending it is busy.
  const announcement = phase === "error" || stopped ? spoken : `${spoken}, ${announceElapsed(seconds)} elapsed`;
  return (
    <span
      id="chat-running"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      title={phase === "waiting" && full ? full : undefined}
      className={"flex min-w-0 items-center gap-1.5 " + className}
    >
      {phase !== "error" && !stopped && (
        <span aria-hidden="true" className="flex shrink-0 items-center gap-0.5">
          <span className="chat-running-dot" />
          <span className="chat-running-dot" />
          <span className="chat-running-dot" />
        </span>
      )}
      <span
        aria-hidden="true"
        className={"min-w-0 truncate " + (phase === "error" ? "text-orange" : "text-text-muted")}
      >
        {visible}
      </span>
      {phase !== "error" && !stopped && (
        <span aria-hidden="true" className="shrink-0 tabular-nums text-text-muted">
          {elapsed}
        </span>
      )}
      <span className="sr-only">{announcement}</span>
    </span>
  );
}
