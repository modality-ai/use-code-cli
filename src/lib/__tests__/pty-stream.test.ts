import { describe, expect, it } from "bun:test";
import { PTY_STREAM_SENTINEL, stripPtyStreamSentinel } from "../pty-stream";

describe("stripPtyStreamSentinel", () => {
  it("strips exactly one leading sentinel and preserves the rest", () => {
    const sentinel = String.fromCharCode(PTY_STREAM_SENTINEL);
    expect(stripPtyStreamSentinel(sentinel + sentinel + "hi\n")).toBe(sentinel + "hi\n");
  });

  it("leaves chunks without a leading sentinel untouched", () => {
    expect(stripPtyStreamSentinel("hi\n\u0000")).toBe("hi\n\u0000");
    expect(stripPtyStreamSentinel("")).toBe("");
  });
});
