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

describe("ChatInput pause/resume toggle", () => {
  it("renders Pause and calls onPause while busy and unpaused", async () => {
    const { button, onPause, onResume } = renderToggle({ busy: true });
    await act();
    expect(button()?.textContent).toContain("⏸️ Pause");
    expect(button()?.getAttribute("aria-label")).toBe("Pause the session (freeze its process)");
    expect(button()?.disabled).toBe(false);
    await act(() => { button().click(); });
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
  });

  it("renders Resume and calls onResume when paused even if not busy", async () => {
    const { button, onPause, onResume } = renderToggle({ paused: true });
    await act();
    expect(button()).toBeTruthy();
    expect(button()?.textContent).toContain("▶️ Resume");
    expect(button()?.getAttribute("aria-label")).toBe("Resume the session");
    await act(() => { button().click(); });
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onPause).not.toHaveBeenCalled();
  });

  it("disables the toggle while sending or pending", async () => {
    const sending = renderToggle({ busy: true, sending: true });
    await act();
    expect(sending.button()?.disabled).toBe(true);

    cleanup();

    const pending = renderToggle({ paused: true, pausePending: true });
    await act();
    expect(pending.button()?.disabled).toBe(true);
  });

  it("keeps the toggle visible while pause is pending even when idle", async () => {
    const { button } = renderToggle({ pausePending: true });
    await act();
    expect([button()?.textContent, button()?.disabled]).toEqual(["⏸️ Pause", true]);
  });

  it("keeps Resume when busy and paused overlap", async () => {
    const { button, onPause, onResume } = renderToggle({ busy: true, paused: true });
    await act();
    await act(() => { button().click(); });
    expect([button()?.textContent, onPause.mock.calls.length, onResume.mock.calls.length]).toEqual(["▶️ Resume", 0, 1]);
  });
});

describe("ChatInput pty style", () => {
  const box = (container: HTMLElement) => container.querySelector("#chat-input-box") as HTMLElement;

  it("uses the default border and no chip for a non-pty session", async () => {
    const { container } = renderToggle();
    await act();
    expect(box(container).className).toContain("border-border");
    expect(box(container).className).not.toContain("border-dashed");
    expect(container.querySelector("#chat-pty-chip")).toBeNull();
    expect(box(container).getAttribute("aria-label")).toBeNull();
  });

  it("marks a pty session with a neutral dashed border and a visible chip", async () => {
    const { container } = renderToggle({ launchedBy: "pty" });
    await act();
    const el = box(container);
    const cls = el.className;
    // The cue is neutral, never the accent hue (that means focus).
    expect(cls).toContain("border-dashed");
    expect(cls).toContain("border-text-muted/60");
    // No standalone accent border class (only the focus-within: variant).
    const classes = cls.split(/\s+/);
    expect(classes.filter((c) => c.startsWith("border-accent-collaboration"))).toEqual([]);
    // Visible chip, not just a title.
    const chip = container.querySelector("#chat-pty-chip") as HTMLElement;
    expect(chip.textContent).toContain("terminal");
    expect(chip.className).toContain("text-xs");
    expect(chip.getAttribute("title")).toContain("started from a terminal");
    expect(el.getAttribute("data-launched-by")).toBe("pty");
    expect(el.getAttribute("aria-label")).toContain("terminal");
  });

  it("renders the chip in the status row, never inside the input box (no pty height jump)", async () => {
    const plain = renderToggle();
    await act();
    const plainKids = Array.from(box(plain.container).children).map((c) => c.tagName + "." + c.className);
    cleanup();

    const { container } = renderToggle({ launchedBy: "pty" });
    await act();
    const chip = container.querySelector("#chat-pty-chip") as HTMLElement;
    expect(box(container).contains(chip)).toBe(false);
    expect(chip.parentElement?.id).toBe("chat-status");
    // Right after the status text, before any pause/reopen controls.
    expect(chip.previousElementSibling?.id).toBe("chat-status-text");
    // The box renders exactly the same children as a non-pty session.
    expect(Array.from(box(container).children).map((c) => c.tagName + "." + c.className)).toEqual(plainKids);
    // Compact: fits the status row's min-h-4 so the row does not grow either.
    for (const t of ["py-px", "leading-none", "shrink-0"]) expect(chip.className.split(/\s+/)).toContain(t);
    expect(chip.className).not.toContain("py-0.5");
  });

  it("keeps the focus ring distinguishable from the pty cue", async () => {
    const { container } = renderToggle({ launchedBy: "pty" });
    await act();
    const cls = box(container).className;
    // Focus adds the accent ring + solid accent border on top of the dashed cue.
    expect(cls).toContain("focus-within:ring-2");
    expect(cls).toContain("focus-within:ring-accent-collaboration/25");
    expect(cls).toContain("focus-within:border-accent-collaboration");
  });
});

describe("ChatInput Re-create reason", () => {
  const reason = (container: HTMLElement) => container.querySelector("#chat-reopen-reason");

  it("shows the visible reason when disabled", async () => {
    const { container } = renderToggle({ canReopen: true, reopenDisabledReason: "No project path available" });
    await act();
    expect(reason(container)?.textContent).toBe("Re-create unavailable: No project path available");
    expect((container.querySelector("#chat-reopen") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows no reason when enabled", async () => {
    const { container } = renderToggle({ canReopen: true });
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

describe("ChatInput Pause while waiting", () => {
  it("relabels Pause when the session is waiting", async () => {
    const { button } = renderToggle({ busy: true, waiting: true });
    await act();
    expect(button().textContent).toBe("⏸️ Pause anyway");
    expect(button().getAttribute("aria-label")).toContain("Pause anyway");
    expect(button().getAttribute("aria-label")).not.toBe("Pause the session (freeze its process)");
    expect(button().getAttribute("title")).toBe("Pause anyway");
  });

  it("keeps plain Pause when busy and not waiting", async () => {
    const { button } = renderToggle({ busy: true });
    await act();
    expect(button().textContent).toBe("⏸️ Pause");
    expect(button().getAttribute("aria-label")).toBe("Pause the session (freeze its process)");
  });

  it("keeps Resume when waiting and paused", async () => {
    const { button } = renderToggle({ busy: true, waiting: true, paused: true });
    await act();
    expect(button().textContent).toBe("▶️ Resume");
    expect(button().getAttribute("aria-label")).toBe("Resume the session");
  });
});

describe("ChatInput Re-create emphasis", () => {
  it("emphasizes Re-create and keeps Pause outlined", async () => {
    const { container } = renderToggle({ canReopen: true, busy: true });
    await act();
    const reopen = container.querySelector("#chat-reopen") as HTMLButtonElement;
    const pause = container.querySelector("#chat-pause") as HTMLButtonElement;
    // Filled accent, like the send button.
    expect(reopen.className).toContain("bg-accent-collaboration");
    expect(reopen.className).toContain("text-white");
    // Pause stays secondary/outlined.
    expect(pause.className).toContain("bg-surface");
    expect(pause.className).toContain("border-border");
    expect(pause.className).not.toContain("bg-accent-collaboration");
    // The focus ring survives the restyle.
    expect(reopen.className).toContain("focus-visible:ring-accent-collaboration");
  });

  it("keeps the disabled state distinguishable and the reason visible", async () => {
    const { container } = renderToggle({ canReopen: true, reopenDisabledReason: "No project path available" });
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

  it("keeps normal statuses muted and unprefixed", async () => {
    for (const chatStatus of ["pausing...", "resumed", "re-creating…", "re-created", "sent"]) {
      const { container } = renderToggle({ chatStatus });
      await act();
      const el = status(container);
      expect(el.textContent).toBe(chatStatus);
      expect(el.className).not.toContain("text-orange");
      await act(async () => { cleanup(); });
    }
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
    const { container } = renderToggle({ canReopen: true, busy: true, reopenDisabledReason: "No project path available" });
    await act();
    const row = container.querySelector("#chat-status") as HTMLElement;
    expect(row.className).toContain("flex-wrap");
    // Still the same single-row layout when everything fits.
    expect(row.className).toContain("items-center");
    expect(row.className).toContain("gap-x-2");
    expect(row.className).toContain("gap-y-1");
    // Re-create is the last child of the row, so it wraps next to the error.
    const buttons = [...row.querySelectorAll("button")].map((b) => b.id);
    expect(buttons[buttons.length - 1]).toBe("chat-reopen");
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
