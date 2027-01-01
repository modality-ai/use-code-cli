import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { leftText } from "../../../../lib/shells";
import ConfirmDialog from "../../schedule/ConfirmDialog";
import { smallButton } from "./modal-dialog";

/** How long the button waits for the news after a Stop that worked. */
const NEWS_MS = 5_000;

/**
 * Ends a command, after a question; its end then comes with the
 * other news. The focus stays on the button while it works.
 */
export default function StopButton({
  id,
  label,
  background,
  stopping,
  left,
  ask,
  announce,
  onFocusLost,
}: {
  /** The shell's. */
  id: string;
  label: string;
  background: boolean;
  /** The server's word: a Stop from any page works on it, or could not end so many processes. */
  stopping?: boolean;
  left?: number;
  ask: () => Record<string, string>;
  announce: (text: string) => void;
  onFocusLost: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const askingRef = useRef(asking);
  askingRef.current = asking;
  // The command ended, and the button goes with the focus on it, or on its question.
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (askingRef.current || (el && document.activeElement === el)) onFocusLost();
    };
  }, []);
  const [phase, setPhase] = useState<"" | "asked" | "done">("");
  // Its end comes a moment after the answer, and takes the button away. If not, it can be pressed again.
  useEffect(() => {
    if (phase !== "done") return;
    const timer = setTimeout(() => setPhase(""), NEWS_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  const busy = phase !== "" || !!stopping;
  const [error, setError] = useState<string | null>(null);
  const stop = async () => {
    setAsking(false);
    setPhase("asked");
    setError(null);
    announce("Stopping");
    let done = false;
    try {
      const res = await fetch("/my/api/session/shell/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...ask(), id, confirmed: true }),
      });
      const answer = await res.json().catch(() => null);
      done = answer?.success === true;
      if (!done) setError(answer?.error || "The server did not answer. The command may still run.");
    } catch {
      setError("The server did not answer. The command may still run.");
    }
    setPhase(done ? "done" : "");
  };
  const problem = error ?? (left && !busy ? leftText(left) : null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-shell-stop=""
        aria-label={`Stop running ${label}`}
        aria-disabled={busy}
        className={smallButton + " ml-auto aria-disabled:cursor-default aria-disabled:opacity-60"}
        onClick={() => {
          if (busy) return;
          // Safari gives a clicked button no focus, and the question returns it here.
          ref.current?.focus();
          setAsking(true);
        }}
      >
        {busy ? "Stopping…" : "Stop running"}
      </button>
      {problem && (
        <span role="alert" className="mt-1.5 basis-full text-sm text-orange">
          {problem}
        </span>
      )}
      {/* On the page itself: in the overlay, which is moved by a transform, it would not cover the screen. */}
      {createPortal(
        <ConfirmDialog
          open={asking}
          title="Stop this command?"
          message={
            <>
              <p className="line-clamp-3 font-semibold wrap-break-word">{label}</p>
              <p className="mt-2">
                {background
                  ? "The session and its other commands keep running. Unsaved work in this command can be lost. If the session is idle, Claude answers with one short turn, and it may start the command again."
                  : "Only this command is stopped. Claude is told that it failed, goes on with its turn, and may start it again. Unsaved work in this command can be lost."}
              </p>
            </>
          }
          confirmLabel="Stop command"
          danger
          onConfirm={() => void stop()}
          onCancel={() => setAsking(false)}
        />,
        document.body,
      )}
    </>
  );
}
