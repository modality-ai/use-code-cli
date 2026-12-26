import { describe, expect, it } from "bun:test";
import { claimRoot, isSameBuild, SHELL_BUILD } from "../shell-build";

describe("shell-build (S3c)", () => {
  it("claims a root once, and the claim is visible on the element itself", () => {
    const root = {};
    expect(claimRoot(root)).toBe(true);
    expect(claimRoot(root)).toBe(false);
    // Registered symbol: another build's copy of the module reads the same key.
    expect((root as Record<symbol, unknown>)[Symbol.for("use-code-cli.hydrated-by")]).toBe(SHELL_BUILD);
    expect(claimRoot({})).toBe(true);
  });

  it("accepts only a module carrying this build's token", () => {
    expect(isSameBuild({ __shellBuild__: SHELL_BUILD })).toBe(true);
    // Another build's token, a bundle from before the token existed, nothing.
    expect(isSameBuild({ __shellBuild__: Object.freeze({}) })).toBe(false);
    expect(isSameBuild({})).toBe(false);
    expect(isSameBuild(null)).toBe(false);
    expect(isSameBuild(undefined)).toBe(false);
  });
});
