import { describe, expect, it } from "bun:test";
import { defaultLayout, SCREEN_INDEX } from "../layout/default-layout";
import { renderLayoutText } from "../layout/preview";
import { breakpointIndexFor } from "../layout/validate";

describe("the text preview", () => {
  it("marks the nav hidden on narrow widths and shown on wide ones", () => {
    const narrow = renderLayoutText(defaultLayout, { cols: 50, rows: 60, widthPx: 390 }).join("\n");
    const wide = renderLayoutText(defaultLayout, { cols: 160, rows: 60, widthPx: 1400 }).join("\n");
    expect(narrow).toContain("side-nav <side-nav>");
    expect(narrow).toContain("(hidden) side-nav <side-nav>");
    expect(wide).not.toContain("(hidden) side-nav");
    // The breakpoint label follows the width, not the column count.
    expect(narrow).toContain("(390px)");
    expect(wide).toContain("(1400px)");
  });

  it("shows exactly one stack child and collapses the rest", () => {
    const session = renderLayoutText(defaultLayout, { stackChild: { page: SCREEN_INDEX.session! } }).join("\n");
    expect(session).toContain("session-screen column");
    expect(session).toContain("sessions-screen (not shown)");
    const sessions = renderLayoutText(defaultLayout, { stackChild: { page: SCREEN_INDEX.sessions! } }).join("\n");
    expect(sessions).toContain("session-screen (not shown)");
    expect(sessions).toContain("sessions-screen column");
  });

  it("truncates to the frame and pads to the requested height", () => {
    const lines = renderLayoutText(defaultLayout, { cols: 30, rows: 60 });
    expect(lines.length).toBe(60);
    expect(lines.every((l) => l.length <= 30)).toBe(true);
    expect(lines.some((l) => l.endsWith("…"))).toBe(true);
  });

  it("maps pixel widths to the documented breakpoints", () => {
    expect(breakpointIndexFor(390)).toBe(-1);
    expect(breakpointIndexFor(768)).toBe(1);
    expect(breakpointIndexFor(1400)).toBe(3);
  });
});
