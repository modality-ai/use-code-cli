import { describe, expect, it } from "bun:test";
import { filterStatusField } from "../flags";
import { named } from "./named-cases";

describe("filterStatusField", () => {
  it("is optional, takes known statuses and rejects a list with any unknown one", async () => {
    await named("is optional — undefined parses", async () => {
      expect(filterStatusField.safeParse(undefined).success).toBe(true);
    });
    await named("accepts a known status", async () => {
      expect(filterStatusField.safeParse("idle")).toEqual({
        success: true,
        data: "idle",
      });
    });
    await named("accepts a comma-separated list with spaces", async () => {
      expect(filterStatusField.safeParse("busy, idle").success).toBe(true);
    });
    await named("accepts the waiting status", async () => {
      expect(filterStatusField.safeParse("waiting")).toEqual({
        success: true,
        data: "waiting",
      });
    });
    await named("rejects an unknown status", async () => {
      expect(filterStatusField.safeParse("bogus").success).toBe(false);
    });
    await named("rejects when any term is unknown", async () => {
      expect(filterStatusField.safeParse("busy,bogus").success).toBe(false);
    });
  });
});
