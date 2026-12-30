import { describe, expect, it } from "bun:test";
import { imageMarker, readInstruction, splitAttachedImage } from "../image-attach-text";

const U = "/tmp/.use-code-cli/uploads/0123456789abcdef.png";

describe("readInstruction", () => {
  it("names every path, one or many", () => {
    expect(readInstruction([U])).toBe(`Read the attached image with the Read tool before answering: ${U}`);
    expect(readInstruction([U, "/b.png"])).toBe(`Read the attached images with the Read tool before answering: ${U}, /b.png`);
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

describe("splitAttachedImage", () => {
  it("splits only the exact ending the chat page and talk write", () => {
    const end = `\n\n[image: ${U}]\n\n${readInstruction([U])}`;
    expect(splitAttachedImage(`look${end}`)).toEqual({ text: "look", path: U });
    for (const other of ["look", `look${end} please`, `look [image: ${U}]\n\n${readInstruction([U])}`, `look\n\n[image: ${U}]\n\n${readInstruction(["/b.png"])}`])
      expect(splitAttachedImage(other)).toBeUndefined();
  });
});
