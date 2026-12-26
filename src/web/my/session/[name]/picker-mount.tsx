/**
 * The chat input's 🎯 selector picker (phrase-14 §1a): open state, the polite
 * live region, the one write into the textarea, and the dialog's mount. A
 * leaf, not a .client module, so no .client imports another (T13). Keeping
 * this out of ChatInput.client.tsx also keeps that file well under the build's
 * on-demand split threshold (LAZY_THRESHOLD in the build tools; a guard test
 * pins it): crossing it turned ChatInput into a suspended import in prod.
 *
 * Build note: the picker is a heavy import, so the build loads it in its own
 * chunk with a fallback while it arrives. Never write the name of that React
 * helper in this file, even in a comment: the build step then assumes it is
 * imported and skips adding it. Pass the picker plain identifiers as props.
 */

import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import SelectorPicker from "./SelectorPicker.client";
import { appendText } from "./SelectorPickerModel";

export function useSelectorPicker(chatRef: React.RefObject<HTMLTextAreaElement | null>) {
  // Mounted only while open, so each open is a fresh capture (P4).
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState("");
  /** The 🎯 button: focus returns to it when the picker closes. */
  const triggerRef = useRef<HTMLButtonElement>(null);

  const show = () => {
    setLive("");
    setOpen(true);
  };
  // Esc / ✕ / backdrop: nothing is appended; focus returns to 🎯.
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  // The picker's only write into the textarea: append one line at the end
  // (never replace, never send), through the same input/resize path as typing.
  const append = (line: string, what: "selector" | "image", notice?: string) => {
    const el = chatRef.current;
    setOpen(false);
    if (!el) return;
    el.value = appendText(el.value, line);
    const EventCtor = el.ownerDocument.defaultView?.Event ?? Event;
    el.dispatchEvent(new EventCtor("input", { bubbles: true }));
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    setLive(notice ?? (what === "image" ? "Image marker added to the message." : "Selector added to the message."));
  };

  // The append confirmation is otherwise silent for screen readers, so this
  // node is always its own polite region.
  const liveRegion = (
    <span id="chat-pick-live" className="sr-only" role="status" aria-live="polite" aria-atomic>
      {live}
    </span>
  );

  // T11: portalled to <body>. Under the session page's fixed bottom bar (z-20)
  // every z-index in the picker was capped there, so on phones the sticky nav
  // column (z-30) drew over the sheet. A portal stays in this React tree:
  // events still bubble to ChatInput. Client only: `open` starts false, so the
  // server never renders it. The loading fallback lands in this fixed corner,
  // never in the input row.
  const dialog =
    open && typeof document !== "undefined"
      ? createPortal(
          <div className="fixed bottom-2 left-2 z-50" data-picker-portal="">
            <SelectorPicker onClose={close} onAppend={append} />
          </div>,
          document.body,
        )
      : null;

  return { open, show, triggerRef, liveRegion, dialog };
}
