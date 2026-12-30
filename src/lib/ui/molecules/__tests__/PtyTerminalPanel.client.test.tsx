import React, { useState } from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import PtyTerminalPanel, { type PtyTerminalPanelProps } from "../PtyTerminalPanel.client";
import { inTurn } from "../../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

// Owns stdin/showRawLog the way ProjectExec does, recording every send.
function Harness({ sent, ...rest }: Partial<PtyTerminalPanelProps> & { sent: string[] }) {
  const [stdin, setStdin] = useState("");
  const [showRawLog, setShowRawLog] = useState(false);
  return (
    <PtyTerminalPanel
      jobId="job-1"
      screen={null}
      screenLive={false}
      screenFailed={false}
      output={null}
      {...rest}
      stdin={stdin}
      onStdinChange={setStdin}
      onSend={(data) => { sent.push(data); }}
      showRawLog={showRawLog}
      onToggleRawLog={() => setShowRawLog((value) => !value)}
    />
  );
}

async function typeInto(field: HTMLInputElement, value: string): Promise<void> {
  // Use the element's own window: reshow-unit renders into its own jsdom.
  // The native prototype setter bypasses React's value tracker so the input event fires.
  const win = field.ownerDocument.defaultView as any;
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function click(el: Element): Promise<void> {
  await act(() => { (el as HTMLElement).click(); });
}

describe("PtyTerminalPanel", () => {
  it("each key button sends its own sequence; Send sends the text", () => inTurn({
    "each key button sends only its own sequence": async () => {
      const sent: string[] = [];
      const { container } = render(<Harness sent={sent} />);
      const expected: Array<[string, string]> = [
        ["#pty-intr", "\u0003"],
        ["#pty-esc", "\u001b"],
        ["#pty-left", "\u001b[D"],
        ["#pty-up", "\u001b[A"],
        ["#pty-down", "\u001b[B"],
        ["#pty-right", "\u001b[C"],
      ];
      for (const [selector] of expected) await click(container.querySelector(selector)!);
      expect(sent).toEqual(expected.map(([, data]) => data));
    },
    "the Enter key button sends a bare CR and leaves typed text in the field": async () => {
      const sent: string[] = [];
      const { container } = render(<Harness sent={sent} />);
      const field = container.querySelector("#pty-input") as HTMLInputElement;
      await typeInto(field, "abc");
      await click(container.querySelector("#pty-enter")!);
      expect(sent).toEqual(["\r"]);
      expect(field.value).toBe("abc");
    },
    "Send sends the typed text plus a newline and clears the field; empty text sends nothing": async () => {
      const sent: string[] = [];
      const { container } = render(<Harness sent={sent} />);
      const field = container.querySelector("#pty-input") as HTMLInputElement;
      const send = container.querySelector("#pty-send")!;
      await click(send);
      expect(sent).toEqual([]);
      await typeInto(field, "yes");
      await click(send);
      expect(sent).toEqual(["yes\n"]);
      expect(field.value).toBe("");
    },
  }, tearDown));

  it("the raw-log toggle shows and hides the ANSI-stripped log", async () => {
    const { container } = render(<Harness sent={[]} output={"\u001b[31mred\u001b[0m"} />);
    const toggle = container.querySelector("#toggle-raw-log")!;
    expect(toggle.textContent).toBe("Show raw log");
    expect(container.querySelector('[data-testid="pty-raw-log"]')).toBeNull();
    await click(toggle);
    expect(toggle.textContent).toBe("Hide raw log");
    expect(container.querySelector('[data-testid="pty-raw-log"]')!.textContent).toBe("red");
    await click(toggle);
    expect(container.querySelector('[data-testid="pty-raw-log"]')).toBeNull();
  });

  it("hides the keystroke bar without a job and labels the screen live or final", () => {
    const { container, rerender } = render(<Harness sent={[]} jobId={null} screen="hi" screenLive />);
    expect(container.querySelector("#pty-input")).toBeNull();
    expect(container.querySelector('[data-testid="pty-screen-status"]')!.textContent).toBe("Live screen");
    expect(container.querySelector('[data-testid="pty-screen"]')!.textContent).toBe("hi");
    rerender(<Harness sent={[]} jobId={null} screen="hi" screenLive={false} />);
    expect(container.querySelector('[data-testid="pty-screen-status"]')!.textContent).toBe("Final screen");
  });

  it("an error is shown, and the raw output when there is no screen", () => inTurn({
    "renders the error between the key row and the screen, and nothing without one": () => {
      const { container, rerender } = render(<Harness sent={[]} screen="hi" error="failed to send input (500)" />);
      const err = container.querySelector(".text-orange") as HTMLElement;
      expect(err.textContent).toBe("failed to send input (500)");
      expect(err.className).toBe("text-orange text-sm mb-2");
      expect(err.previousElementSibling!.querySelector("#pty-enter")).not.toBeNull();
      expect(err.nextElementSibling!.getAttribute("data-testid")).toBe("pty-screen-status");
      rerender(<Harness sent={[]} screen="hi" error={null} />);
      expect(container.querySelector(".text-orange")).toBeNull();
    },
    "falls back to the stripped raw output when the screen failed": () => {
      const { container } = render(<Harness sent={[]} screenFailed output={"\u001b[1mbold\u001b[0m"} />);
      expect(container.querySelector('[data-testid="pty-screen"]')).toBeNull();
      expect(container.querySelector('[data-testid="pty-raw-fallback"]')!.textContent).toBe("bold");
    },
  }, tearDown));
});
