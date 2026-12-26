import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { act, render } from "reshow-unit";
import { ReturnLabel } from "../ReturnLabel";
import { originOf, recordNavigation, resetReturnPointForTests } from "../../../lib/web/return-point";
import { installFakeSessionStorage, pinUrl } from "../../../lib/testing/fake-session-storage";

/** Phase 20 rule, applied to server pages (T5b): /my/addon's Back chip reads "Addon", not "my/addon". */
let undo: Array<() => void> = [];
beforeEach(() => {
  const s = installFakeSessionStorage();
  undo.push(s.restore);
  resetReturnPointForTests();
});
afterEach(() => {
  cleanup();
  for (const u of undo.reverse()) u();
  undo = [];
});

describe("ReturnLabel", () => {
  it("registers the page's human label: a page left from /my/addon remembers 'Addon'", async () => {
    undo.push(pinUrl("http://localhost/my/addon"));
    const prevTitle = document.title;
    document.title = "my/addon";
    try {
      const r = render(<div><ReturnLabel path="/my/addon" label="Addon" /></div>);
      await act(() => {}, 10);
      expect(r.container.innerHTML).toBe("<div></div>");
      const now = Date.now();
      recordNavigation("/my/addon", "/my/see-desktop", now);
      expect(originOf("/my/see-desktop", now)?.label).toBe("Addon");
    } finally {
      document.title = prevTitle;
    }
  });

  it("without it, the fallback is the document title (the raw route dir this fixes)", () => {
    document.title = "my/addon";
    const now = Date.now();
    recordNavigation("/my/addon", "/my/see-desktop", now);
    expect(originOf("/my/see-desktop", now)?.label).toBe("my/addon");
    document.title = "";
  });
});
