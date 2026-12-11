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
      chatStatus=""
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

describe("ChatInput Re-create reason", () => {
  const reason = (container: HTMLElement) => container.querySelector("#chat-reopen-reason");

  it("shows the visible reason when disabled", async () => {
    const { container } = renderToggle({ chatStatus: "error: session is offline", canReopen: true, reopenDisabledReason: "No project path available" });
    await act();
    expect(reason(container)?.textContent).toBe("Re-create unavailable: No project path available");
    expect((container.querySelector("#chat-reopen") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows no reason when enabled", async () => {
    const { container } = renderToggle({ chatStatus: "error: session is offline", canReopen: true });
    await act();
    expect(reason(container)).toBeNull();
    expect((container.querySelector("#chat-reopen") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows no reason when Re-create is absent", async () => {
    const { container } = renderToggle({ reopenDisabledReason: "No project path available" });
    await act();
    expect(container.querySelector("#chat-reopen")).toBeNull();
    expect(reason(container)).toBeNull();
  });
});

describe("ChatInput Re-create emphasis", () => {
  it("emphasizes Re-create (the recovery action) with the filled accent", async () => {
    const { container } = renderToggle({ chatStatus: "error: session is offline", canReopen: true });
    await act();
    const reopen = container.querySelector("#chat-reopen") as HTMLButtonElement;
    // Filled accent, like the send button.
    expect(reopen.className).toContain("bg-accent-collaboration");
    expect(reopen.className).toContain("text-white");
    // The focus ring survives the restyle.
    expect(reopen.className).toContain("focus-visible:ring-accent-collaboration");
  });

  it("keeps the disabled state distinguishable and the reason visible", async () => {
    const { container } = renderToggle({ chatStatus: "error: session is offline", canReopen: true, reopenDisabledReason: "No project path available" });
    await act();
    const reopen = container.querySelector("#chat-reopen") as HTMLButtonElement;
    expect(reopen.disabled).toBe(true);
    expect(reopen.className).toContain("disabled:opacity-50");
    expect(reopen.className).toContain("disabled:cursor-not-allowed");
    expect(container.querySelector("#chat-reopen-reason")?.textContent).toContain("No project path available");
  });
});

describe("ChatInput status styling", () => {
  const status = (container: HTMLElement) => container.querySelector("#chat-status-text") as HTMLElement;

  it("renders an error in orange with a warning glyph and no prefix", async () => {
    const { container } = renderToggle({ chatStatus: "error: session is offline" });
    await act();
    const el = status(container);
    expect(el.textContent).toBe("⚠ session is offline");
    expect(el.textContent).not.toContain("error:");
    expect(el.className).toContain("text-orange");
  });

  it("renders no row at all for a non-error status (only errors keep it)", async () => {
    for (const chatStatus of ["pausing...", "resumed", "re-creating…", "re-created", "sent"]) {
      const { container } = renderToggle({ chatStatus });
      await act();
      expect(container.querySelector("#chat-status")).toBeNull();
      expect(status(container)).toBeNull();
      // The picker's announcement is still mounted.
      expect(container.querySelector("#chat-pick-live")).not.toBeNull();
      await act(async () => { cleanup(); });
    }
  });

  it("keeps an error visible while a plain status renders nothing at all", async () => {
    const plain = renderToggle({ chatStatus: "sent" });
    await act();
    expect(plain.container.querySelector("#chat-status")).toBeNull();
    await act(async () => { cleanup(); });
    const { container } = renderToggle({ chatStatus: "error: session is offline" });
    await act();
    const row = container.querySelector("#chat-status") as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("⚠ session is offline");
    expect(container.querySelector("#chat-status-text")?.className).toContain("text-orange");
  });

  it("announces the error once (one live region, one text)", async () => {
    const { container } = renderToggle({ chatStatus: "error: boom" });
    await act();
    const regions = container.querySelectorAll("[role='status'], [aria-live]");
    expect(regions.length).toBe(1);
    expect(regions[0].textContent?.match(/boom/g)?.length).toBe(1);
  });
});

describe("ChatInput status row layout", () => {
  it("wraps on narrow screens without dropping the row layout", async () => {
    const { container } = renderToggle({ canReopen: true, chatStatus: "error: boom", reopenDisabledReason: "No project path available" });
    await act();
    // The row only exists for an error, so give it one.
    const row = container.querySelector("#chat-status") as HTMLElement;
    expect(row.className).toContain("flex-wrap");
    // Still the same single-row layout when everything fits.
    expect(row.className).toContain("items-center");
    expect(row.className).toContain("gap-x-2");
    expect(row.className).toContain("gap-y-1");
    // Re-create is the only control left in the row.
    expect([...row.querySelectorAll("button")].map((b) => b.id)).toEqual(["chat-reopen"]);
    // The helper line lives outside the row and is not affected.
    expect(container.querySelector("#chat-reopen-reason")?.className).not.toContain("flex-wrap");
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
      <ChatInput chatOpen chatRef={chatRef} chatStatus="" sending={false} busy={false} uploadedImage={null} onImageChange={() => {}} onSend={onSend} onPause={() => {}} paused={false} onResume={() => {}} {...props} />,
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
