import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import ChatInput from "../ChatInput.client";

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
