import { afterEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import ContextBar from "../ContextBar.client";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

function barEl(container: HTMLElement): HTMLElement {
  return container.querySelector("#context-bar") as HTMLElement;
}

async function fireKey(el: HTMLElement, key: string): Promise<KeyboardEvent> {
  const win = el.ownerDocument.defaultView as any;
  const event = new win.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    el.dispatchEvent(event);
  });
  return event;
}

describe("ContextBar", () => {
  it("shows a labelled teaser, or is hidden and inert without one", () => inTurn({
    "is hidden and inert when there is no pinned message": () => {
      const { container } = render(
        <ContextBar bar={null} open={false} onToggle={() => {}} />,
      );
      const bar = barEl(container);
      expect(bar).not.toBeNull();
      expect(bar.style.visibility).toBe("hidden");
      expect(bar.getAttribute("tabindex")).toBe("-1");
      expect(bar.getAttribute("aria-label")).toBe("Pinned message");
      expect(bar.getAttribute("aria-expanded")).toBe("false");
    },
    "shows the teaser and its accessible label": () => {
      const { container } = render(
        <ContextBar bar={{ index: 2, teaser: "hello world" }} open={false} onToggle={() => {}} />,
      );
      const bar = barEl(container);
      expect(bar.style.visibility).toBe("visible");
      expect(bar.getAttribute("tabindex")).toBe("0");
      expect(bar.getAttribute("aria-label")).toBe("Pinned message: hello world");
      expect(bar.textContent).toContain("❯ You");
      expect(bar.textContent).toContain("hello world");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("toggles on a click, Enter and Space, not on other keys or inside the open panel", () => inTurn({
    "toggles on click": async () => {
      const onToggle = mock(() => {});
      const { container } = render(
        <ContextBar bar={{ index: 0, teaser: "hi" }} open={false} onToggle={onToggle} />,
      );
      await act(() => {
        barEl(container).click();
      });
      expect(onToggle).toHaveBeenCalledTimes(1);
    },
    "toggles on Enter and Space but not other keys": async () => {
      const onToggle = mock(() => {});
      const { container } = render(
        <ContextBar bar={{ index: 0, teaser: "hi" }} open={false} onToggle={onToggle} />,
      );
      const bar = barEl(container);

      const enter = await fireKey(bar, "Enter");
      expect(enter.defaultPrevented).toBe(true);
      const space = await fireKey(bar, " ");
      expect(space.defaultPrevented).toBe(true);
      await fireKey(bar, "a");

      expect(onToggle).toHaveBeenCalledTimes(2);
    },
    "does not toggle when clicking inside the expanded panel": async () => {
      const onToggle = mock(() => {});
      const { container } = render(
        <ContextBar bar={{ index: 0, teaser: "hi" }} open onToggle={onToggle}>
          <p>body</p>
        </ContextBar>,
      );
      const panel = barEl(container).querySelector("p") as HTMLElement;
      await act(() => {
        panel.click();
      });
      expect(onToggle).not.toHaveBeenCalled();
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("reflects the open state and renders children only when open", () => {
    const closed = render(
      <ContextBar bar={{ index: 0, teaser: "hi" }} open={false} onToggle={() => {}}>
        <p>body</p>
      </ContextBar>,
    );
    expect(closed.container.textContent).not.toContain("body");
    expect(barEl(closed.container).getAttribute("aria-expanded")).toBe("false");

    const opened = render(
      <ContextBar bar={{ index: 0, teaser: "hi" }} open onToggle={() => {}}>
        <p>body</p>
      </ContextBar>,
    );
    expect(opened.container.textContent).toContain("pinned message");
    expect(opened.container.textContent).toContain("body");
    expect(barEl(opened.container).getAttribute("aria-expanded")).toBe("true");
  });

});
