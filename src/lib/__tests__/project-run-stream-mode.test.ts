import { describe, expect, it } from "bun:test";
import { consumeStreamToWriter } from "../project-run-stream-mode";

describe("consumeStreamToWriter", () => {
  it("forwards chunks in order and resolves on close", async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    const written: number[] = [];
    const writer = { write: (c: Uint8Array) => { for (const b of c) written.push(b); } };
    await consumeStreamToWriter(stream, writer);
    expect(written).toEqual([1, 2, 3]);
  });
});
