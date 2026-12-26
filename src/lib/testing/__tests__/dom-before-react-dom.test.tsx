import { afterEach, expect, it, mock } from "bun:test";
// Deliberately ahead of reshow-unit (which creates the DOM): most browser tests
// import in this order, and tools/test-preload.ts has to make it safe.
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render } from "reshow-unit";

afterEach(cleanup);

it("T25: react-dom loads with a DOM: keydown and input reach React without any earlier focus", async () => {
  const onKeyDown = mock(() => {});
  const onChange = mock(() => {});
  const { container } = render(<input value="" onKeyDown={onKeyDown} onChange={onChange} />);
  const input = container.querySelector("input")!;
  const w = input.ownerDocument.defaultView as any;

  await act(() => { input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(onKeyDown).toHaveBeenCalledTimes(1);

  await act(() => {
    // The prototype setter, so React's value tracker sees a user edit.
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!.call(input, "a");
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  });
  expect(onChange).toHaveBeenCalledTimes(1);
});
