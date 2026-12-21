import { describe, expect, it } from "bun:test";
import { imageMarker, matchesSentText, readInstruction } from "../image-attach-text";

const U = "/tmp/.use-code-cli/uploads/0123456789abcdef.png";

describe("matchesSentText", () => {
  it("matches identical text regardless of whitespace", () => {
    expect(matchesSentText("plain  message", "plain message\n", false)).toBe(true);
  });

  it("rejects a text-only send that merely shares a prefix", () => {
    expect(matchesSentText("plain message", "plain message with more words", false)).toBe(false);
    expect(matchesSentText("plain message", `plain message [image: ${U}]`, false)).toBe(false);
  });

  it("accepts the web upload's appended marker when the send carried one", () => {
    expect(matchesSentText("look at this", `look at this\n\n[image: ${U}]`, true)).toBe(true);
  });

  it("accepts a typed path talk rewrote inline, via its Read line", () => {
    const recorded = `look at [image: ${U}], then fix it\n\n${readInstruction([U])}`;
    expect(matchesSentText("look at ~/Desktop/shot.png, then fix it", recorded, false)).toBe(true);
    expect(matchesSentText("look at ~/Desktop/shot.png, then break it", recorded, false)).toBe(false);
  });

  it("accepts Claude Code's [Image #N] for an upload pasted into the terminal", () => {
    expect(matchesSentText("這個呢？", "[Image #8]這個呢？", true)).toBe(true);
    expect(matchesSentText("這個呢？", "[Image #8]那個呢？", true)).toBe(false);
    // Without an upload the placeholder is the user's own text.
    expect(matchesSentText("這個呢？", "[Image #8]這個呢？", false)).toBe(false);
  });

  it("accepts a typed upload marker the terminal send turned into a pasted image", () => {
    const typed = `fix this\n\n- Screenshot: [image: ${U}]\n- Selector: .btn`;
    expect(matchesSentText(typed, "fix this\n\n- Screenshot: \n- Selector: .btn\n[Image #1]", false)).toBe(true);
    expect(matchesSentText(typed, "fix this\n\n- Screenshot: \n- Selector: .other\n[Image #1]", false)).toBe(false);
  });

  it("accepts a typed marker with spaces that talk normalized", () => {
    const recorded = `see [image: ${U}]\n\n${readInstruction([U])}`;
    expect(matchesSentText("see [image:  /Users/me/a shot.png ]", recorded, false)).toBe(true);
  });
});

describe("imageMarker", () => {
  it("returns a fresh regex, so one caller's lastIndex never leaks into another", () => {
    const first = imageMarker();
    first.exec(`[image: ${U}]`);
    expect(first.lastIndex).toBeGreaterThan(0);
    expect(imageMarker().lastIndex).toBe(0);
  });
});
