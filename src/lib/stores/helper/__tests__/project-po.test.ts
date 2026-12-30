import { describe, expect, it } from "bun:test";
import { defaultProjectPo } from "../project-po";
import { inTurn } from "../../../__tests__/named-cases";

describe("defaultProjectPo", () => {
  it("defaultProjectPo: the folder's name", () => inTurn({
    "uses the last path segment of cwd": () => {
      expect(defaultProjectPo("dir", "/a/b/proj")).toBe("po-proj");
    },
    "falls back to dirName when cwd has no segments": () => {
      expect(defaultProjectPo("dirName", "/")).toBe("po-dirName");
    },
    "handles a cwd without trailing slash": () => {
      expect(defaultProjectPo("d", "/x/y")).toBe("po-y");
    },
    "handles empty cwd": () => {
      expect(defaultProjectPo("fallback", "")).toBe("po-fallback");
    },
  }));
});