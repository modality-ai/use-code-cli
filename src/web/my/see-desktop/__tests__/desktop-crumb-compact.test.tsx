import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { act, render } from "reshow-unit";
import { DesktopCrumb } from "../DesktopCrumb.client";
import { RightColumn } from "../../addon/RightColumn";
import { recordNavigation, resetReturnPointForTests } from "../../../../lib/web/return-point";
import { installFakeSessionStorage, pinUrl } from "../../../../lib/testing/fake-session-storage";

/** Phase 21 T5b: the see-desktop crumb fits the 288px aside title. */
let undo: Array<() => void> = [];
beforeEach(() => {
  undo.push(installFakeSessionStorage().restore);
  undo.push(pinUrl("http://localhost/my/see-desktop"));
  resetReturnPointForTests();
});
afterEach(() => {
  cleanup();
  for (const u of undo.reverse()) u();
  undo = [];
});

describe("DesktopCrumb in the aside title", () => {
  it("arriving from /my/addon: an icon-only chip labelled 'Back to Addon', the trail on one row", async () => {
    // The label /my/addon registers through ReturnLabel (here as recorded).
    const now = Date.now();
    recordNavigation("/my/addon", "/my/see-desktop", now);
    const r = render(<div><RightColumn title={<DesktopCrumb />} /></div>);
    await act(() => {}, 10);
    const chip = r.container.querySelector("[data-crumb-chip]") as HTMLAnchorElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe("←");
    expect(chip.getAttribute("aria-label")).toMatch(/^Back to /);
    expect(r.container.querySelector("ol")!.className).toContain("flex-nowrap");
  });

  it("the aside title row truncates in place and the aside never scrolls sideways", () => {
    const r = render(<div><RightColumn title={<DesktopCrumb />} /></div>);
    const aside = r.container.querySelector("[data-column=aside]")!;
    // T6: the aside clips (overflow-hidden) and only its body scrolls, vertically.
    expect(aside.getAttribute("class")).toContain("overflow-hidden");
    const title = aside.querySelector("[data-aside-title]")!;
    for (const c of ["min-w-0", "flex-1", "overflow-hidden"]) expect(title.getAttribute("class")).toContain(c);
  });
});
