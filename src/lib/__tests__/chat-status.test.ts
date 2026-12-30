import { describe, expect, it } from "bun:test";
import { errorStatus, parseStatus } from "../chat-status";
import { named } from "./named-cases";

describe("chat status contract", () => {
  it("an error status keeps its message on both sides; anything else passes through", async () => {
    await named("round-trips an error through both sides", async () => {
      expect(parseStatus(errorStatus("boom"))).toEqual({ isError: true, message: "boom" });
    });
    await named("treats the prefix case-insensitively, as the old regex did", async () => {
      expect(parseStatus("Error: nope").isError).toBe(true);
      expect(parseStatus("Error: nope").message).toBe("nope");
    });
    await named("passes normal statuses through unchanged", async () => {
      for (const s of ["resumed", "sent", "re-creating…"]) {
        expect(parseStatus(s)).toEqual({ isError: false, message: s });
      }
    });
    await named("never produces an empty error message", async () => {
      expect(parseStatus("error: ").message).toBe("failed");
      expect(parseStatus(errorStatus(undefined)).message).toBe("failed");
    });
  });
});
