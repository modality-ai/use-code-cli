import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import ChatInput from "../ChatInput.client";
import { nodes, pickBlock } from "./selector-picker-fixture";

afterEach(() => cleanup());

const renderToggle = (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) => {
  const { container } = render(
    <ChatInput
      sessionId="s1"
      chatOpen
      chatRef={React.createRef<HTMLTextAreaElement>()}
      sending={false}
     
      uploadedImage={null}
      onImageChange={() => {}}
      onSend={() => {}}
      {...props}
    />
  );
  return { container };
};

describe("ChatInput no longer owns Interrupt or the terminal badge", () => {
  // Both moved to the session page's control row / switcher button: the input
  // keeps only the error row, so these pin the absence here.
  it("renders no Interrupt control and no terminal chip, whatever the props", async () => {
    const { container } = renderToggle({});
    await act();
    expect(container.querySelector("#chat-interrupt")).toBeNull();
    expect(container.querySelector("#chat-pty-chip")).toBeNull();
    // The picker's live region survives the trimmed row.
    expect(container.querySelector("#chat-pick-live")).not.toBeNull();
  });
});

describe("ChatInput no longer owns chat feedback", () => {
  // The error text is the RunningIndicator's job and lives in SessionView; the
  // input keeps only the picker's announcement.
  it("renders no error row, whatever the props", async () => {
    const { container } = renderToggle({});
    await act();
    expect(container.querySelector("#chat-error")).toBeNull();
    expect(container.querySelector("#chat-error-text")).toBeNull();
    // The picker's announcement is still mounted.
    expect(container.querySelector("#chat-pick-live")).not.toBeNull();
  });
});

// ---- OQ-23: the 🎯 picker contract at the ChatInput boundary -----------------
// Minimal contract only: the mount condition, append (never replace), and
// never-send. Picker internals are owned by SelectorPicker.client.test.tsx.
describe("ChatInput 🎯 picker contract (OQ-23)", () => {
  let originalFetch: typeof fetch;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  const capture = () => ({
    success: true,
    data: {
      capture: {
        path: "/u/see-1.png",
        url: "/my/api/upload-list/see-1.png",
        marker: "[image: /u/see-1.png]",
        mode: "page",
        dpr: 2,
        scroll: { x: 0, y: 1200 },
        viewport: { w: 1280, h: 800 },
        doc: { w: 1280, h: 2000 },
        capturedAt: "2026-12-10T12:04:31.000Z",
      },
      nodes,
      scrollAfter: { x: 0, y: 1200 },
    },
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) =>
      ({
        status: 200,
        json: async () => (url === "/my/api/see/pick-capture" ? capture() : { success: false, error: "no route", code: "server" }),
      }) as Response) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const renderChat = (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) => {
    const chatRef = React.createRef<HTMLTextAreaElement>();
    const onSend = mock(() => {});
    const { container } = render(
      <ChatInput sessionId="s1" chatOpen chatRef={chatRef} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={onSend} {...props} />,
    );
    const pick = () => container.querySelector("#chat-pick") as HTMLButtonElement | null;
    const picker = () => document.querySelector("#selector-picker");
    return { container, chatRef, onSend, pick, picker };
  };

  /** Type into the picker's Selector field through the real input event. */
  const typeSelector = async (value: string) => {
    const input = document.querySelector("#selector-picker-field") as HTMLInputElement;
    await act(() => {
      input.value = value;
      input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
    }, 10);
  };
  const addButton = () =>
    Array.from(document.querySelectorAll("#selector-picker button")).find((b) => b.textContent === "Add to message") as HTMLButtonElement;

  it("mounts the picker only while open", async () => {
    const { pick, picker } = renderChat();
    await act();
    expect(picker()).toBeNull();
    await act(() => { pick()!.click(); });
    await settle();
    expect(picker()).toBeTruthy();
    expect(pick()!.getAttribute("aria-expanded")).toBe("true");
    // Esc closes it: the dialog unmounts again.
    await act(() => { document.dispatchEvent(new (document.defaultView as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(picker()).toBeNull();
    expect(pick()!.getAttribute("aria-expanded")).toBe("false");
  });

  it("appends a picker line to the textarea instead of replacing its content", async () => {
    const { pick, chatRef } = renderChat();
    await act();
    chatRef.current!.value = "Existing draft";
    await act(() => { pick()!.click(); });
    await settle();
    await typeSelector("@e12");
    await act(async () => { addButton().click(); });
    await settle();
    expect(chatRef.current!.value).toBe("Existing draft\n" + pickBlock("use-code-cli see '@e12'", { tail: " (content only, no size check)" }));
    // Appended at the end, not replaced: the draft is still the prefix.
    expect(chatRef.current!.value.startsWith("Existing draft")).toBe(true);
  });

  it("appending does not send the message", async () => {
    const { pick, chatRef, onSend } = renderChat();
    await act();
    await act(() => { pick()!.click(); });
    await settle();
    await typeSelector("@e12");
    await act(async () => { addButton().click(); });
    await settle();
    expect(chatRef.current!.value).not.toBe("");
    expect(onSend).not.toHaveBeenCalled();
  });
});

// ---- Draft persistence: sessionStorage, per session, one write per event ----
describe("ChatInput draft persistence", () => {
  const KEY = "draft:s1";
  const renderChat = (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) =>
    render(
      <ChatInput
        sessionId="s1"
        chatOpen
        chatRef={React.createRef<HTMLTextAreaElement>()}
        sending={false}
        uploadedImage={null}
        onImageChange={() => {}}
        onSend={() => {}}
        {...props}
      />,
    );
  const textarea = () => document.querySelector("#chat-input") as HTMLTextAreaElement;
  const type = async (value: string) => {
    const el = textarea();
    await act(() => {
      el.value = value;
      el.dispatchEvent(new (el.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
    });
  };
  // A real focus/blur: React delegates onBlur through focusout, so a
  // synthetic "blur" event would never reach the handler.
  const blur = async () => {
    const el = textarea();
    el.focus();
    await act(() => { el.blur(); });
  };

  beforeEach(() => { window.sessionStorage.clear(); });
  afterEach(() => { window.sessionStorage.clear(); });

  it("writes only on blur, never per keystroke", async () => {
    renderChat();
    await act();
    await type("hello");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    await blur();
    expect(window.sessionStorage.getItem(KEY)).toBe("hello");
    // It is sessionStorage, not localStorage.
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("keeps one key per session id", async () => {
    renderChat();
    await act();
    await type("for s1");
    await blur();
    cleanup();
    renderChat({ sessionId: "s2" });
    await act();
    expect(textarea().value).toBe("");
    await type("for s2");
    await blur();
    expect(window.sessionStorage.getItem("draft:s1")).toBe("for s1");
    expect(window.sessionStorage.getItem("draft:s2")).toBe("for s2");
  });

  it("restores on mount into an empty box without stealing focus", async () => {
    window.sessionStorage.setItem(KEY, "saved draft");
    renderChat();
    await act();
    expect(textarea().value).toBe("saved draft");
    expect(document.activeElement).not.toBe(textarea());
  });

  it("never restores over text the user already typed", async () => {
    window.sessionStorage.setItem(KEY, "saved draft");
    renderChat();
    await act();
    await type("typed first");
    // A remount of the same session keeps what is in the box.
    expect(textarea().value).toBe("typed first");
  });

  it("discards the draft when the box is blurred empty", async () => {
    renderChat();
    await act();
    await type("temporary");
    await blur();
    expect(window.sessionStorage.getItem(KEY)).toBe("temporary");
    await type("");
    await blur();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    // And it stays discarded after a remount.
    cleanup();
    renderChat();
    await act();
    expect(textarea().value).toBe("");
  });

  it("flushes on unmount, so navigating away mid-typing keeps the draft", async () => {
    renderChat();
    await act();
    await type("typed then switched");
    // No blur: a session switch navigates away.
    cleanup();
    expect(window.sessionStorage.getItem(KEY)).toBe("typed then switched");
  });

  it("flushes on pagehide", async () => {
    renderChat();
    await act();
    await type("closing the tab");
    await act(() => { window.dispatchEvent(new (window as any).Event("pagehide")); });
    expect(window.sessionStorage.getItem(KEY)).toBe("closing the tab");
  });
});
