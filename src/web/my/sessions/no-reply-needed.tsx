/**
 * REASON: This is a plain module, not a .client one, because the sessions page and the session switcher both import it
 * and .client modules must not import each other. It also keeps SessionsApp under the build's auto-split size.
 */
import React, { useRef, useState } from "react";
import { asksUserQuestion, classifyWaiting, waitingFull, waitingSummary } from "../../../lib/needs-you/waiting-text";

interface AskingSession {
  name?: string;
  sessionId?: string;
  status?: string;
  waitingFor?: string;
  asksUser?: string | null;
  updatedAt?: string;
  statusUpdatedAt?: string | null;
}

/**
 * REASON: The key includes `statusUpdatedAt`, so the same words asked again in a later turn count as a new question.
 */
export const questionKey = (s: AskingSession): string =>
  JSON.stringify([s.sessionId || s.name, s.asksUser, s.statusUpdatedAt]);

/**
 * INFO: The "No reply needed" button, for a session whose last reply ended on a question. It never shows for a session
 * blocked on a terminal prompt, which stays blocked until it is answered there. Callers set `key` to questionKey(s), so
 * a failed save is not shown on the session's next question.
 */
export function NoReplyNeeded({
  s,
  className = "",
  onDone,
}: {
  s: AskingSession;
  className?: string;
  /** INFO: `focusFree` is false when the user moved the focus to another control during the save. */
  onDone: (focusFree: boolean) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<"ready" | "saving" | "failed">("ready");
  const [error, setError] = useState("");
  const target = String(s.sessionId || s.name || "").trim();
  if (!target || !asksUserQuestion(s)) return null;

  const dismiss = async () => {
    if (state === "saving") return;
    setState("saving");
    let why = "";
    try {
      const r = await fetch("/my/api/session/un-needs-you", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: target, question: s.asksUser }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d?.success === false) why = String(d?.error || `request failed (${r.status})`);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    setError(why);
    setState(why ? "failed" : "ready");
    if (why) return;
    const active = document.activeElement;
    const focusFree = !active || active === document.body || active === ref.current;
    // REASON: This button is about to disappear, so its focus moves to the card's Stop button.
    if (ref.current && active === ref.current) {
      ref.current
        .closest('[data-card-wrap], [role="listitem"]')
        ?.querySelector<HTMLElement>('button[aria-label^="Stop session"]')
        ?.focus();
    }
    onDone(focusFree);
  };

  const text = state === "saving" ? "Saving…" : state === "failed" ? "Not saved, retry" : "No reply needed";
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-no-reply-needed=""
        // REASON: A disabled button drops the focus, so aria-disabled is used instead.
        aria-disabled={state === "saving"}
        aria-label={`${text}: ${s.name || target}`}
        title={error ? `Could not save: ${error}` : "Remove “Needs you” until this session asks again"}
        className={
          "shrink-0 cursor-pointer whitespace-nowrap rounded-sm border border-border bg-surface text-sm text-text-primary hover:bg-border/30 aria-disabled:cursor-progress aria-disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " +
          className
        }
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          // REASON: Safari does not focus a clicked button, so it is focused here.
          e.currentTarget.focus();
          void dismiss();
        }}
      >
        {text}
      </button>
      {error && <span role="alert" className="sr-only">{`Could not save: ${error}`}</span>}
    </>
  );
}

/**
 * INFO: The sessions page's status line, such as "James · busy". A session that needs the user shows the reason instead
 * of the status, and a question also gets the "No reply needed" button.
 */
export function SessionStatusLine({ s, hero, now }: { s: AskingSession; hero?: string; now: number | null }) {
  // REASON: A dismissed question is hidden at once, because the live list only drops it on its next push.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const asking = asksUserQuestion(s) && dismissed !== questionKey(s);
  // REASON: `now` is null until the first client refresh, so server-rendered markup never shows the "(maybe stale)"
  // marker.
  const waiting = s.status === "waiting" || asking ? classifyWaiting({ ...s, now }) : null;
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1 truncate font-code text-sm text-text-muted">
        {(hero || "-") + " · "}
        {s.status === "busy" && <span aria-hidden="true">{"⏳ "}</span>}
        {waiting ? <span data-waiting-reason="" title={waitingFull(waiting)}>{waitingSummary(waiting)}</span> : s.status || "-"}
      </div>
      {asking && <NoReplyNeeded key={questionKey(s)} s={s} className="px-3 py-1" onDone={() => setDismissed(questionKey(s))} />}
    </div>
  );
}
