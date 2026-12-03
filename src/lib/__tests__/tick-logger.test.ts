import { describe, expect, it } from "bun:test";
import { createTickLogger } from "../tick-logger";

describe("createTickLogger", () => {
  it("prefixes the module and an ISO-8601 UTC timestamp", () => {
    const lines: string[] = [];
    createTickLogger("unit", (line) => lines.push(line))("hello");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[unit\] hello$/,
    );
  });

  it("never throws when the log function throws", () => {
    const logger = createTickLogger("unit", () => {
      throw new Error("boom");
    });

    expect(() => logger("hello")).not.toThrow();
  });
});
