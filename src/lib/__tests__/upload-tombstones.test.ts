import { describe, expect, it } from "bun:test";
import { cancelCtx, ctxIdOf, isCtxCancelled, isCtxId } from "../upload-tombstones";

const ID = "0b9f1c2e-4a5d-4e6f-8a7b-9c0d1e2f3a4b";

describe("upload tombstones (OQ-21 part 2)", () => {
  it("only the strict ctx-<uuid>.jpg / .png names carry an id", () => {
    expect(ctxIdOf(`ctx-${ID}.jpg`)).toBe(ID);
    expect(ctxIdOf(`ctx-${ID}.png`)).toBe(ID);
    for (const name of ["context.jpg", `ctx-${ID}.gif`, `ctx-${ID}.jpg.png`, "../ctx-${ID}.jpg", `ctx-${ID.toUpperCase()}.jpg`, "see-edited-123.png", "1796931082038-h5skiz9h.jpg"]) {
      expect(ctxIdOf(name)).toBeNull();
    }
    expect(isCtxId(ID)).toBe(true);
    expect(isCtxId(`ctx-${ID}.jpg`)).toBe(false);
    expect(isCtxId("../x")).toBe(false);
  });

  it("a tombstone lasts 10 minutes", () => {
    const id = "1b9f1c2e-4a5d-4e6f-8a7b-9c0d1e2f3a4b";
    const t0 = 1_000_000;
    cancelCtx(id, t0);
    expect(isCtxCancelled(id, t0 + 10 * 60_000 - 1)).toBe(true);
    expect(isCtxCancelled(id, t0 + 10 * 60_000)).toBe(false);
  });
});
