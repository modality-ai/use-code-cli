import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { renderToString } from "react-dom/server";
import { render, act } from "reshow-unit";
import ChatInput from "../ChatInput.client";

/**
 * T11: the 🎯 picker (sheet + backdrop) renders through a portal to <body>.
 * Inside the session page's fixed bottom bar (z-20) its z-indexes were capped
 * at the bar's stacking context, so the sticky phone nav column (z-30) drew
 * over the sheet. The bar is reproduced here as the composer's parent.
 */

let originalFetch: typeof fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  // The picker captures on open; leave it pending (no network in tests).
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const chat = () => (
  <div data-composer-bar="" className="bg-surface fixed right-0 bottom-0 left-0 z-20">
    <ChatInput
      sessionId="s1"
      chatOpen
      chatRef={React.createRef<HTMLTextAreaElement>()}
      sending={false}
      uploadedImage={null}
      onImageChange={() => {}}
      onSend={() => {}}
    />
  </div>
);

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const pick = () => document.querySelector("#chat-pick") as HTMLButtonElement;
const portals = () => document.querySelectorAll("[data-picker-portal]");
const escape = () =>
  act(() => {
    document.dispatchEvent(new (document.defaultView as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

describe("ChatInput 🎯 picker portal (T11)", () => {
  it("the open picker's root is a child of <body>, outside the composer bar", async () => {
    render(chat());
    await act();
    expect(portals()).toHaveLength(0);
    await act(() => { pick().click(); });
    await settle();
    const root = document.querySelector("[data-picker-portal]")!;
    expect(root.parentElement).toBe(document.body);
    expect(root.getAttribute("class")).toBe("fixed bottom-2 left-2 z-50");
    // Sheet and backdrop both inside the portal, neither inside the bar.
    const bar = document.querySelector("[data-composer-bar]")!;
    const dialog = document.querySelector("#selector-picker")!;
    const backdrop = document.querySelector("[data-picker-backdrop]")!;
    expect(root.contains(dialog) && root.contains(backdrop)).toBe(true);
    expect(bar.contains(dialog) || bar.contains(backdrop)).toBe(false);
  });

  it("keeps Escape closing it and focus returning to 🎯", async () => {
    render(chat());
    await act();
    await act(() => { pick().click(); });
    await settle();
    expect(pick().getAttribute("aria-expanded")).toBe("true");
    await escape();
    expect(portals()).toHaveLength(0);
    expect(document.querySelector("#selector-picker")).toBeNull();
    expect(pick().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(pick());
  });

  it("StrictMode: one portal node per open, none left after close or unmount", async () => {
    const r = render(<React.StrictMode>{chat()}</React.StrictMode>);
    await act();
    for (let i = 0; i < 2; i++) {
      await act(() => { pick().click(); });
      await settle();
      expect(portals()).toHaveLength(1);
      expect(document.querySelectorAll("#selector-picker")).toHaveLength(1);
      await escape();
      expect(portals()).toHaveLength(0);
    }
    await act(() => { pick().click(); });
    await settle();
    expect(portals()).toHaveLength(1);
    r.unmount();
    expect(portals()).toHaveLength(0);
    expect(document.querySelector("#selector-picker")).toBeNull();
    // Mount again after the cleanup: still exactly one.
    render(<React.StrictMode>{chat()}</React.StrictMode>);
    await act();
    await act(() => { pick().click(); });
    await settle();
    expect(portals()).toHaveLength(1);
  });

  it("the server render has no picker and no portal (closed until a client click)", () => {
    const html = renderToString(chat());
    expect(html).toContain('id="chat-pick"');
    expect(html).not.toContain("data-picker-portal");
    expect(html).not.toContain("selector-picker");
  });
});
