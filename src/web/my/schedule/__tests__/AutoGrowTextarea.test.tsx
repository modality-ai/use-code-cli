import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React, { createRef } from "react";
import { render, act } from "reshow-unit";
import AutoGrowTextarea from "../AutoGrowTextarea";

afterEach(() => cleanup());

function setScrollHeight(el: HTMLTextAreaElement, value: number) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => value });
}

async function inputInto(el: HTMLTextAreaElement, value: string) {
  const EventCtor = (el.ownerDocument.defaultView as any)?.Event ?? Event;
  await act(() => {
    el.value = value;
    el.dispatchEvent(new EventCtor("input", { bubbles: true }));
  });
}

describe("AutoGrowTextarea", () => {
  it("renders a single-row textarea with chat-input sizing defaults", () => {
    const { container } = render(<AutoGrowTextarea value="" onInput={() => {}} />);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(textarea.getAttribute("rows")).toBe("1");
    expect(textarea.className).toContain("resize-none");
    expect(textarea.style.maxHeight).toBe("160px");
  });

  it("grows to content height on input", async () => {
    const { container } = render(<AutoGrowTextarea value="" onInput={() => {}} />);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    setScrollHeight(textarea, 80);
    await inputInto(textarea, "line1\nline2");
    expect(textarea.style.height).toBe("80px");
  });

  it("caps growth at the max height", async () => {
    const { container } = render(<AutoGrowTextarea value="" onInput={() => {}} />);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    setScrollHeight(textarea, 300);
    await inputInto(textarea, "a\nb\nc\nd\ne\nf\ng");
    expect(textarea.style.height).toBe("160px");
  });

  it("resizes on mount with the measured content height", () => {
    // The callback ref runs before layout effects, so the mount-time resize
    // sees the measured scrollHeight.
    const measureOnAttach = (el: HTMLTextAreaElement | null) => {
      if (el) setScrollHeight(el, 120);
    };
    const { container } = render(<AutoGrowTextarea ref={measureOnAttach} value="" onInput={() => {}} />);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea.style.height).toBe("120px");
  });

  it("resizes when a controlled value changes without an input event", async () => {
    const { container, rerender } = render(<AutoGrowTextarea value="a\nb" onInput={() => {}} />);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;

    setScrollHeight(textarea, 120);
    await act(() => {
      rerender(<AutoGrowTextarea value="a" onInput={() => {}} />);
    });
    expect(textarea.style.height).toBe("120px");

    setScrollHeight(textarea, 40);
    await act(() => {
      rerender(<AutoGrowTextarea value="" onInput={() => {}} />);
    });
    expect(textarea.style.height).toBe("40px");
  });

  it("forwards its ref to the textarea element", () => {
    const ref = createRef<HTMLTextAreaElement>();
    const { container } = render(<AutoGrowTextarea ref={ref} value="" onInput={() => {}} />);
    expect(ref.current).toBe(container.querySelector("textarea"));
    expect(ref.current?.ownerDocument.defaultView).toBeDefined();
  });
});
