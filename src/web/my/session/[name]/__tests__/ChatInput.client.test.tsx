import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import ChatInput from "../ChatInput.client";
import { nodes } from "./selector-picker-fixture";

afterEach(() => cleanup());

const renderToggle = (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) => {
  const onPause = mock(() => {});
  const onResume = mock(() => {});
  const { container } = render(
    <ChatInput
      chatOpen
      chatRef={React.createRef<HTMLTextAreaElement>()}
      sending={false}
      busy={false}
      uploadedImage={null}
      onImageChange={() => {}}
      onSend={() => {}}
      onPause={onPause}
      paused={false}
      onResume={onResume}
      {...props}
    />
  );
  return { container, onPause, onResume, button: () => container.querySelector("#chat-pause") as HTMLButtonElement };
};

describe("ChatInput no longer owns Pause or the terminal badge", () => {
  // Both moved to the session page's control row / switcher button: the input
  // keeps only the error row, so these pin the absence here.
  it("renders no Pause control and no terminal chip, whatever the props", async () => {
    const { container } = renderToggle({});
    await act();
    expect(container.querySelector("#chat-pause")).toBeNull();
    expect(container.querySelector("#chat-pty-chip")).toBeNull();
    // The picker's live region survives the trimmed row.
    expect(container.querySelector("#chat-pick-live")).not.toBeNull();
  });
});

describe("ChatInput no longer owns chat feedback", () => {
  // The error text is the RunningIndicator's job and Re-create rides its row
  // in SessionView; the input keeps only the picker's announcement.
  it("renders no error row and no Re-create, whatever the props", async () => {
    const { container } = renderToggle({});
    await act();
    expect(container.querySelector("#chat-error")).toBeNull();
    expect(container.querySelector("#chat-error-text")).toBeNull();
    expect(container.querySelector("#chat-reopen")).toBeNull();
    expect(container.querySelector("#chat-reopen-reason")).toBeNull();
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
      <ChatInput chatOpen chatRef={chatRef} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={onSend} {...props} />,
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
    expect(chatRef.current!.value).toBe("Existing draft\n`!use-code-cli see '@e12'  # content only: no size check`");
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
