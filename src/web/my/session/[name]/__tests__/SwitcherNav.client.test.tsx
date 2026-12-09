import { describe, expect, it } from "bun:test";
import { isEditableTarget } from "../SwitcherNav.client";

describe("isEditableTarget", () => {
  it("treats input/textarea/select/contentEditable as editable, everything else not", () => {
    const targets = [
      { tagName: "INPUT" },
      { tagName: "textarea" },
      { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
      { tagName: "BUTTON" },
      { tagName: "DIV", isContentEditable: false },
      {},
      null,
    ] as unknown as (EventTarget | null)[];
    expect(targets.map(isEditableTarget)).toEqual([true, true, true, true, false, false, false, false]);
  });
});
