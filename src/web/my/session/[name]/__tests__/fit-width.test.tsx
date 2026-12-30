import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { named } from "../../../../../lib/__tests__/named-cases";
import ChatInput from "../ChatInput.client";
import { SessionCard } from "../SessionSwitcher.client";

/**
 * What must follow the real width of its box. happy-dom has no layout: every
 * element here is `width` wide, and a resize is `resizeTo`.
 */
let width = 0;
let textHeight = 0;
let measured = 0;
let observers: (() => void)[] = [];
let restore: (() => void)[] = [];
const stub = (target: any, key: string, descriptor: PropertyDescriptor) => {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  restore.push(() => (old ? Object.defineProperty(target, key, old) : delete target[key]));
};
const resizeTo = async (next: number) => {
  width = next;
  await act(() => observers.forEach((run) => run()));
};

beforeEach(() => {
  observers = [];
  const proto = window.HTMLElement.prototype;
  stub(proto, "clientWidth", { get: () => width });
  stub(proto, "offsetWidth", { get: () => width });
  stub(proto, "scrollHeight", { get: () => (measured++, textHeight) });
  // "w" and "m" are twice as wide as the rest.
  const measureText = (text: string) => ({ width: [...text].reduce((sum, c) => sum + (/[wm]/.test(c) ? 16 : 8), 0) });
  stub(window.HTMLCanvasElement.prototype, "getContext", { value: () => ({ measureText }) });
  stub(globalThis, "ResizeObserver", {
    writable: true,
    value: class {
      constructor(run: () => void) { observers.push(run); }
      observe() {}
      disconnect() {}
    },
  });
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  for (const undo of restore.splice(0).reverse()) undo();
});

it("a card shows the end of its name after one ellipsis, or the whole name, at every width", async () => {
  const shown = (name: string) => document.querySelector(`span[title="${name}"]`)!.textContent!;
  for (const current of [false, true]) for (const compact of [false, true]) for (const name of ["wanda-a-very-long-check-end", "wwwwmmmmwwwwmmmmwwwwmmmm-end"])
    await named(`${name}${current ? ", current" : ""}${compact ? ", sheet" : ""}`, async () => {
      width = 190;
      render(<SessionCard s={{ name, sessionId: name } as any} current={current} compact={compact} now={null} />);
      await act();
      for (const next of [190, 134]) {
        await resizeTo(next);
        const text = shown(name);
        expect(text.split("…")).toHaveLength(2);
        expect(name.endsWith(text.split("…")[1]!)).toBe(true);
        expect([...text].reduce((sum, c) => sum + (/[wm]/.test(c) ? 16 : 8), 0)).toBeLessThan(next);
      }
      await resizeTo(600);
      expect(shown(name)).toBe(name);
      cleanIt({ withoutJsdom: true });
      observers = [];
    });
});

it("the message field: one row while empty, else a new height when its width changes, and only then", async () => {
  const ref = React.createRef<HTMLTextAreaElement>();
  // scrollHeight also counts the placeholder, which can wrap at 360.
  [width, textHeight] = [118, 68];
  render(<ChatInput sessionId="s" chatOpen chatRef={ref} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={() => {}} />);
  await act();
  expect(ref.current!.style.height).toBe("auto");
  ref.current!.value = "a text of two lines";
  await resizeTo(119);
  expect(ref.current!.style.height).toBe("68px");
  textHeight = 44;
  await resizeTo(900);
  expect(ref.current!.style.height).toBe("44px");
  // Its own new height is reported too: nothing to do then.
  const before = measured;
  await resizeTo(900);
  expect(measured).toBe(before);
});
