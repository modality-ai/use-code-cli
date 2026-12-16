import React, { useLayoutEffect, useRef, useState } from "react";
import SelectorPicker from "./SelectorPicker.client";
import { appendText } from "./SelectorPickerModel";
import { useChatDraft } from "./chat-draft";

const MAX_INPUT_HEIGHT = 160;

interface ChatInputProps {
  /** The session the draft belongs to: one sessionStorage key per session. */
  sessionId: string;
  chatOpen: boolean;
  chatRef: React.RefObject<HTMLTextAreaElement | null>;
  sending: boolean;
  uploadedImage: string | null;
  onImageChange: (path: string | null) => void;
  onSend: () => void;
  /** Bump after the parent clears the textarea so its height resets too. */
  resetSignal?: number;
}

function ChatInputImpl({ sessionId, chatOpen, chatRef, sending, uploadedImage, onImageChange, onSend, resetSignal = 0 }: ChatInputProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  // 🎯 selector picker (phrase-14 §1a): mounted only while open, so each
  // open is a fresh capture (P4).
  const [pickOpen, setPickOpen] = useState(false);
  const [pickLive, setPickLive] = useState("");
  const pickRef = useRef<HTMLButtonElement>(null);
  const autoGrow = () => {
    const el = chatRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT) + "px";
  };

  const draft = useChatDraft({ sessionId, chatRef, onRestore: () => autoGrow() });

  // Programmatic value clears (after a successful send) do not fire input
  // events, so sync the height whenever the parent signals a reset.
  useLayoutEffect(() => {
    autoGrow();
    // A send cleared the box directly: keep the draft ref in step with it.
    draft.sync();
  }, [resetSignal]);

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

  // The picker's announcement: the append confirmation is otherwise silent
  // for screen readers, so this node is always its own polite region.
  const pickLiveRegion = (
    <span id="chat-pick-live" className="sr-only" role="status" aria-live="polite" aria-atomic>
      {pickLive}
    </span>
  );

  return (
    <>
      <div className={(chatOpen ? "block" : "hidden") + " w-full"} role="group" aria-label="Chat input">
        <div
          id="chat-input-box"
          className={
            // No pty cue here: the terminal badge rides the session switcher
            // button now, so the input box keeps its plain border (accent
            // stays reserved for focus).
            "flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 shadow-sm transition-colors focus-within:ring-2 focus-within:ring-accent-collaboration/25 focus-within:border-accent-collaboration"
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
              aria-keyshortcuts="Enter"
              title="Enter to send · Shift+Enter for a new line"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode="text"
              rows={1}
              onInput={(e) => {
                draft.onInput(e);
                autoGrow();
              }}
              onBlur={draft.onBlur}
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
      {pickLiveRegion}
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
    </>
  );
}

export default React.memo(ChatInputImpl);
