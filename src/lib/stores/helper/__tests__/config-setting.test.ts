import { describe, expect, it } from "bun:test";
import { eachCase } from "../../../__tests__/named-cases";
import { resolveConfigSetting } from "../config-setting";

describe("resolveConfigSetting", () => {
  it("anything but a non-blank string is unset and uses the fallback", () => {
    eachCase<unknown>({ undefined: undefined, null: null, empty: "", blank: "  ", number: 7 }, (stored) =>
      expect(resolveConfigSetting(stored, "fallback")).toEqual({ raw: "", effective: "fallback", isDefault: true }));
  });

  it("a stored value wins, trimmed, even when it equals the fallback", () => {
    expect(resolveConfigSetting(" x ", "fallback")).toEqual({ raw: "x", effective: "x", isDefault: false });
    expect(resolveConfigSetting("same", "same")).toEqual({ raw: "same", effective: "same", isDefault: false });
  });
});
