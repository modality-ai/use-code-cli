import { describe, expect, it } from "bun:test";
import { errorStatus, parseStatus } from "../chat-status";

describe("chat status contract", () => {
  it("round-trips an error through both sides", () => {
    expect(parseStatus(errorStatus("boom"))).toEqual({ isError: true, message: "boom" });
  });

  it("treats the prefix case-insensitively, as the old regex did", () => {
    expect(parseStatus("Error: nope").isError).toBe(true);
    expect(parseStatus("Error: nope").message).toBe("nope");
  });

  it("passes normal statuses through unchanged", () => {
    for (const s of ["resumed", "sent", "re-creating…"]) {
      expect(parseStatus(s)).toEqual({ isError: false, message: s });
    }
  });

  it("never produces an empty error message", () => {
    expect(parseStatus("error: ").message).toBe("failed");
    expect(parseStatus(errorStatus(undefined)).message).toBe("failed");
  });
});
