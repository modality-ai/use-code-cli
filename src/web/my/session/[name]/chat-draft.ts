/**
 * The chat input's draft, kept per session in sessionStorage (never
 * localStorage): it should survive a remount or a reload of this tab, not
 * outlive it. Every access is best-effort - private mode, disabled storage or
 * quota errors just mean no draft, never a broken input.
 */

import { useEffect, useRef } from "react";

const PREFIX = "draft:";

/** `draft:<sessionId>`: one key per session, so sessions never collide. */
function draftKey(sessionId: string): string {
  return `${PREFIX}${sessionId}`;
}

/** sessionStorage, or undefined when it is unavailable (SSR, private mode). */
function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function readDraft(sessionId: string): string {
  try {
    return storage()?.getItem(draftKey(sessionId)) ?? "";
  } catch {
    return "";
  }
}

/** Empty text is a discarded draft: the key is removed, not stored blank. */
export function writeDraft(sessionId: string, text: string): void {
  try {
    const store = storage();
    if (!store) return;
    if (text) store.setItem(draftKey(sessionId), text);
    else store.removeItem(draftKey(sessionId));
  } catch {
    // Private mode / quota: the draft is lost on remount, the input is not.
  }
}

interface DraftInput {
  sessionId: string;
  chatRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Called after a restored draft is written into the box (height sync). */
  onRestore?: () => void;
}

/**
 * Draft persistence for one textarea: restore once on mount (only into an
 * empty box, never stealing focus), then one write per blur, page hide or
 * unmount - never per keystroke. The ref holds the latest value so the unmount
 * cleanup does not capture stale state: switching sessions navigates away
 * without a guaranteed blur.
 */
export function useChatDraft({ sessionId, chatRef, onRestore }: DraftInput) {
  const draftRef = useRef("");
  const flush = () => writeDraft(sessionId, draftRef.current);
  useEffect(() => {
    const el = chatRef.current;
    const saved = readDraft(sessionId);
    draftRef.current = el?.value ?? "";
    if (el && saved && !el.value) {
      el.value = saved;
      draftRef.current = saved;
      onRestore?.();
    }
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
      flush();
    };
    // Session identity only: re-running per render would restore the draft
    // over text the user just cleared.
  }, [sessionId]);
  return {
    onInput: (e: React.FormEvent<HTMLTextAreaElement>) => {
      draftRef.current = e.currentTarget.value;
    },
    onBlur: flush,
    /**
     * Re-read the box after a programmatic clear (a send empties it without an
     * input event): otherwise the next flush - the unmount when navigating
     * away - would write the sent text back as a draft.
     */
    sync: () => {
      draftRef.current = chatRef.current?.value ?? "";
    },
  };
}
