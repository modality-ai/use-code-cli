import { describe, expect, it } from "bun:test";
import { SESSION_EVENTS_POLL_INTERVAL_MS } from "../constants";

describe("session events poll interval", () => {
  it("is three seconds", () => {
    expect(SESSION_EVENTS_POLL_INTERVAL_MS).toBe(3000);
  });
});
