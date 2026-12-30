import { describe, expect, it } from "bun:test";
import { prettyJson, prettyJsonFile, tryPrettyJson, DEFAULT_JSON_INDENT } from "../json";
import { inTurn } from "../../__tests__/named-cases";

describe("prettyJson", () => {
  it("prettyJson", () => inTurn({
    "pretty-prints a value": () => {
      expect(prettyJson({ a: 1 })).toBe('{\n  "a": 1\n}');
    },
    "uses default indent 2": () => {
      expect(DEFAULT_JSON_INDENT).toBe(2);
    },
  }));
});

describe("prettyJsonFile", () => {
  it("adds a trailing newline", () => {
    expect(prettyJsonFile({ a: 1 })).toBe('{\n  "a": 1\n}\n');
  });
});

describe("tryPrettyJson", () => {
  it("tryPrettyJson: null unless the text is JSON", () => inTurn({
    "returns null for non-string": () => {
      expect(tryPrettyJson(42)).toBeNull();
    },
    "pretty-prints valid JSON text": () => {
      expect(tryPrettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    },
    "returns null for invalid JSON": () => {
      expect(tryPrettyJson("not json")).toBeNull();
    },
  }));
});
