import { describe, expect, it } from "bun:test";
import { MIN_DRAG_PX } from "../useRegionDrag";

describe("useRegionDrag", () => {
  it("exports the click-vs-selection threshold the pointer release uses", () => {
    // A press that moves less than this in either direction is a click, not a selection.
    expect(MIN_DRAG_PX).toBe(4);
  });
});
