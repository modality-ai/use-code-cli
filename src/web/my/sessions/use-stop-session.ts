"use client";

import { useState } from "react";
import type { Session } from "./SessionsApp.client";

/** How one card's Stop reads now: the request in flight, or the error it hit. */
export interface StopState {
  pending: boolean;
  error?: string;
}

/**
 * Stopping a session, shared by the legacy card tree and the layout's card
 * mod so the two cannot drift: same endpoint, same body, same optimistic
 * removal, same per-card pending/error bookkeeping.
 *
 * State is keyed per session: stopping one card never disables another, and
 * an error belongs to the card that hit it.
 */
export function useStopSession(onStopped?: (key: string) => void) {
  // The key of every in-flight stop (a Set: several cards may stop at once).
  const [pending, setPending] = useState<Record<string, true>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const stop = async (s: Session) => {
    const key = String(s.sessionId || s.name || "").trim();
    if (!key || pending[key]) return;
    setPending((prev) => ({ ...prev, [key]: true }));
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const r = await fetch("/my/api/session/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: key }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d?.success === false) {
        setErrors((prev) => ({
          ...prev,
          [key]: String(d?.message || `Stop failed (${r.status})`),
        }));
        return;
      }
      // Optimistically drop the session from the list; the SSE stream will
      // reconcile (and re-add it) if the stop did not actually land.
      onStopped?.(key);
    } catch (err) {
      // The SSE refresh may arrive later, but the card says what happened now.
      setErrors((prev) => ({ ...prev, [key]: String((err as Error)?.message || err) }));
    } finally {
      setPending((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  /** The Stop state of one session (by the same key the endpoint receives). */
  const stateOf = (s: Session): StopState => {
    const key = String(s.sessionId || s.name || "").trim();
    return { pending: pending[key] === true, error: errors[key] };
  };

  return { stop, stateOf };
}
