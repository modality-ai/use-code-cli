import React, { useLayoutEffect, useRef, useState } from "react";
import { parseStatus } from "../../../../lib/chat-status";
import SelectorPicker from "./SelectorPicker.client";
import { appendText } from "./selector-picker-model";

const MAX_INPUT_HEIGHT = 160;

interface ChatInputProps {
  chatOpen: boolean;
  chatRef: React.RefObject<HTMLTextAreaElement | null>;
  chatStatus: string;
  sending: boolean;
  busy: boolean;
  uploadedImage: string | null;
  onImageChange: (path: string | null) => void;
  onSend: () => void;
  onPause: () => void;
  paused: boolean;
  onResume: () => void;
  pausePending?: boolean;
  /** A failed resume offers a Re-create recovery action. */
  canReopen?: boolean;
  reopening?: boolean;
  onReopen?: () => void;
  /** Why Re-create is unavailable (missing session id or project path). */
  reopenDisabledReason?: string;
  /** "pty" when the session was launched by our pty host. */
  launchedBy?: "pty" | null;
  /** The session is waiting on the user; Pause must not read as the action. */
  waiting?: boolean;
  /** Bump after the parent clears the textarea so its height resets too. */
  resetSignal?: number;
}

function ChatInputImpl({ chatOpen, chatRef, chatStatus, sending, busy, uploadedImage, onImageChange, onSend, onPause, paused, onResume, pausePending = false, canReopen = false, reopening = false, onReopen, reopenDisabledReason, launchedBy, waiting = false, resetSignal = 0 }: ChatInputProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  // 🎯 selector picker (phrase-14 §1a): mounted only while open, so each
  // open is a fresh capture (P4).
  const [pickOpen, setPickOpen] = useState(false);
  const [pickLive, setPickLive] = useState("");
  const pickRef = useRef<HTMLButtonElement>(null);
  // Errors get the same orange + warning glyph as a failed optimistic entry;
  // the text after the prefix stays, so the glyph is never the only signal.
  const { isError: statusIsError, message: statusMessage } = parseStatus(chatStatus);

  const autoGrow = () => {
    const el = chatRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT) + "px";
  };

  // Programmatic value clears (after a successful send) do not fire input
  // events, so sync the height whenever the parent signals a reset.
  useLayoutEffect(() => { autoGrow(); }, [resetSignal]);

  const openPicker = () => {
    setPickLive("");
    setPickOpen(true);
  };
  // Esc / ✕ / backdrop: nothing is appended; focus returns to 🎯.
  const closePicker = () => {
    setPickOpen(false);
    pickRef.current?.focus();
  };
  // The picker's only write into the textarea: append one line at the end
  // (never replace, never send), through the same input/resize path as typing.
  const appendFromPicker = (line: string, what: "selector" | "image", notice?: string) => {
    const el = chatRef.current;
    setPickOpen(false);
    if (!el) return;
    el.value = appendText(el.value, line);
    const EventCtor = el.ownerDocument.defaultView?.Event ?? Event;
    el.dispatchEvent(new EventCtor("input", { bubbles: true }));
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    setPickLive(notice ?? (what === "image" ? "Image marker added to the message." : "Selector added to the message."));
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/my/api/upload", { method: "POST", body: form });
      const data = await res.json();
      if (res.ok && data?.success && data.path) onImageChange(data.path);
    } catch {
      // ignore upload errors
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <>
      <div className={(chatOpen ? "block" : "hidden") + " w-full"} role="group" aria-label="Chat input">
        <div
          id="chat-input-box"
          data-launched-by={launchedBy ?? undefined}
          aria-label={launchedBy === "pty" ? "Chat input, launched from the terminal" : undefined}
          className={
            // The pty cue is a neutral dashed border (same 1px width: no height
            // cost) plus the "terminal" chip in the status row below, never
            // the accent hue: accent is reserved for focus (the ring + border
            // on focus-within), so the permanent state cannot read as focus.
            "flex flex-col gap-2 rounded-2xl border bg-surface p-3 shadow-sm transition-colors focus-within:ring-2 focus-within:ring-accent-collaboration/25 focus-within:border-accent-collaboration " +
            (launchedBy === "pty" ? "border-dashed border-text-muted/60" : "border-border")
          }
        >
          {uploadedImage && (
            <div className="flex items-center gap-2 px-1">
              <img
                src={`/my/api/upload-list/${encodeURIComponent(uploadedImage.split("/").pop() || "")}`}
                alt="Uploaded image preview"
                className="h-12 w-12 object-cover rounded-lg border border-border"
              />
              <button
                type="button"
                className="h-11 w-11 flex items-center justify-center rounded-full text-sm text-text-muted hover:bg-border/30 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                onClick={() => onImageChange(null)}
                aria-label="Remove uploaded image"
              >✕</button>
              <span className="text-xs text-text-muted">Image attached</span>
            </div>
          )}
          <div className="flex items-end gap-1">
            <button
              type="button"
              className="shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-text-muted cursor-pointer disabled:opacity-50 hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              onClick={() => fileRef.current?.click()}
              disabled={sending || uploading}
              aria-label={uploading ? "Uploading image" : "Upload image"}
              title="Attach an image"
            >📎</button>
            {chatOpen && (
              <button
                ref={pickRef}
                id="chat-pick"
                type="button"
                className="shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-text-muted cursor-pointer disabled:opacity-50 hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                onClick={openPicker}
                disabled={sending}
                aria-label="Pick an element from the browser"
                title="Pick a selector for use-code-cli see"
                aria-haspopup="dialog"
                aria-expanded={pickOpen}
              >🎯</button>
            )}
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleFile} tabIndex={-1} />
            <textarea
              id="chat-input"
              ref={chatRef}
              className="peer flex-1 min-w-0 resize-none overflow-y-auto bg-transparent text-text-primary placeholder:text-text-muted focus:outline-none px-2 py-2.5 leading-6"
              style={{ maxHeight: MAX_INPUT_HEIGHT }}
              placeholder="Send a message…"
              aria-label="Send a message to this session"
              aria-describedby="chat-status"
              aria-keyshortcuts="Enter"
              title="Enter to send · Shift+Enter for a new line"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode="text"
              rows={1}
              onInput={autoGrow}
              onKeyDown={(e) => {
                // Never hijack Enter while an IME is composing (Japanese,
                // Chinese, Korean input) — that would commit a half-made word.
                if ((e.nativeEvent as any).isComposing) return;
                const isTouchDevice =
                  typeof navigator !== "undefined" &&
                  typeof window !== "undefined" &&
                  (navigator.maxTouchPoints > 0 || "ontouchstart" in window);
                if (e.key === "Enter" && !e.shiftKey && !isTouchDevice) {
                  e.preventDefault();
                  if (!sending) onSend();
                }
              }}
            />
            <button
              id="chat-send"
              type="button"
              className="shrink-0 h-11 w-11 flex items-center justify-center rounded-full bg-accent-collaboration text-white text-lg cursor-pointer disabled:opacity-50 peer-placeholder-shown:opacity-50 hover:enabled:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              onClick={onSend}
              disabled={sending}
              aria-label="Send message to the session"
              title="Send message (Enter)"
            >↑</button>
          </div>
        </div>
      </div>
      <div
        id="chat-status"
        role="status"
        aria-live="polite"
        // Wraps on narrow screens so the error text and the buttons never
        // overflow; with room to spare it stays a single centered row.
        // Re-create is the last child, so it wraps adjacent to the error.
        className={(chatOpen ? "flex" : "hidden") + " flex-wrap text-xs text-text-muted mt-1 items-center gap-x-2 gap-y-1 min-h-4"}
      >
        <span id="chat-status-text" className={statusIsError ? "text-orange" : undefined}>
          {statusIsError ? `⚠ ${statusMessage}` : chatStatus}
        </span>
        {launchedBy === "pty" && (
          // Lives in the status row, not the input box, so its arrival (meta
          // comes after mount) never grows the box. py-px + leading-none keeps
          // it within the row's min-h-4: the row does not grow either.
          <span
            id="chat-pty-chip"
            title="This session's process was started from a terminal"
            className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border bg-border/20 px-2 py-px leading-none text-xs text-text-muted"
          >
            ⌨ terminal
          </span>
        )}
        {(busy || paused || pausePending) && (
          <button
            id="chat-pause"
            type="button"
            className="shrink-0 min-h-10 px-3 rounded-lg border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50 hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
            onClick={paused ? onResume : onPause}
            disabled={sending || pausePending}
            aria-label={
              paused
                ? "Resume the session"
                : waiting
                  ? "Pause anyway - the session is waiting for you and pausing is not the way to answer it"
                  : "Pause the session (freeze its process)"
            }
            title={waiting && !paused ? "Pause anyway" : undefined}
          >{paused ? "▶️ Resume" : waiting ? "⏸️ Pause anyway" : "⏸️ Pause"}</button>
        )}
        {canReopen && (
          <button
            id="chat-reopen"
            type="button"
            // Emphasized recovery action (same filled accent as send); the
            // secondary Pause/Resume stays outlined. text-white on the accent
            // token meets AA, and a disabled Re-create drops to 50% opacity
            // and a not-allowed cursor so it stays distinguishable.
            className="shrink-0 min-h-10 px-3 rounded-lg border border-accent-collaboration bg-accent-collaboration text-white font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed hover:enabled:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
            onClick={onReopen}
            disabled={reopening || !!reopenDisabledReason}
            aria-busy={reopening}
            title={reopenDisabledReason || "Re-create this session from its project, name and id"}
            aria-label={reopenDisabledReason ? `Re-create session unavailable: ${reopenDisabledReason}` : "Re-create this session"}
            aria-describedby={reopenDisabledReason ? "chat-reopen-reason" : undefined}
          >{reopening ? "Re-creating…" : "Re-create"}</button>
        )}
        {/* Picker append confirmation: read out through this one live region, last so the chip stays next to the text
            (flow §5), not shown (the appended line is the visible result). */}
        <span id="chat-pick-live" className="sr-only">{pickLive}</span>
      </div>
      {/* The build splits heavy .client imports into on-demand chunks, so a
          loading fallback can show while the picker arrives: it lands in this
          fixed corner, never in the input row. (Never write the name of that
          React helper in this file, even in a comment: the build step then
          assumes it is imported and skips adding it.) */}
      {pickOpen && (
        <div className="fixed bottom-2 left-2 z-50">
          <SelectorPicker onClose={closePicker} onAppend={appendFromPicker} />
        </div>
      )}
      {/* A disabled Re-create must explain itself: title never shows on focus
          or touch, so the reason is also visible text. */}
      {canReopen && reopenDisabledReason && (
        <p id="chat-reopen-reason" className="text-xs text-text-muted mt-1">
          Re-create unavailable: {reopenDisabledReason}
        </p>
      )}
    </>
  );
}

export default React.memo(ChatInputImpl);
