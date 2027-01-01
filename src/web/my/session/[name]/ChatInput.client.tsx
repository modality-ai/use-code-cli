import React, { useLayoutEffect, useRef, useState } from "react";
import { useChatDraft } from "./chat-draft";
import { useSelectorPicker } from "./picker-mount";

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
  // 🎯 selector picker: state, live region and dialog live in a leaf (T13).
  const picker = useSelectorPicker(chatRef);
  const autoGrow = () => {
    const el = chatRef.current;
    if (!el) return;
    el.style.height = "auto";
    // Empty: one row (rows={1}). scrollHeight would count a wrapped placeholder.
    if (el.value) el.style.height = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT) + "px";
  };

  const draft = useChatDraft({ sessionId, chatRef, onRestore: () => autoGrow() });

  // Programmatic value clears (after a successful send) do not fire input
  // events, so sync the height whenever the parent signals a reset.
  useLayoutEffect(() => {
    autoGrow();
    // A send cleared the box directly: keep the draft ref in step with it.
    draft.sync();
  }, [resetSignal]);

  // The text wraps by width, so a new width needs a new height. Our own height changes leave the width alone: no loop.
  useLayoutEffect(() => {
    const el = chatRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth === width) return;
      width = el.offsetWidth;
      if (width) autoGrow();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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
                className="h-12 w-12 object-contain rounded-lg border border-border"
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
          <div className="flex items-end gap-1 max-[320px]:flex-wrap">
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
                ref={picker.triggerRef}
                id="chat-pick"
                type="button"
                className="shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-text-muted cursor-pointer disabled:opacity-50 hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                onClick={picker.show}
                disabled={sending}
                aria-label="Pick an element from the browser"
                title="Pick a selector for use-code-cli see"
                aria-haspopup="dialog"
                aria-expanded={picker.open}
              >🎯</button>
            )}
            <input id="chat-image-file" name="image" ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleFile} tabIndex={-1} />
            <textarea
              id="chat-input"
              ref={chatRef}
              className="peer flex-1 max-[320px]:order-first max-[320px]:basis-full min-w-0 resize-none overflow-y-auto bg-transparent text-text-primary placeholder:text-text-muted placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap focus:outline-none px-2 py-2.5 leading-6"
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
              className="shrink-0 max-[320px]:ml-auto h-11 w-11 flex items-center justify-center rounded-full bg-accent-collaboration text-accent-ink text-lg cursor-pointer disabled:opacity-50 peer-placeholder-shown:opacity-50 hover:enabled:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              onClick={onSend}
              disabled={sending}
              aria-label="Send message to the session"
              title="Send message (Enter)"
            >↑</button>
          </div>
        </div>
      </div>
      {picker.liveRegion}
      {picker.dialog}
    </>
  );
}

export default React.memo(ChatInputImpl);
