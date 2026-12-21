import { describe, expect, it } from "bun:test";
import { whichClaude, whichCdpCli } from "../whichBin";

describe("whichClaude", () => {
  it("returns the path when claude is found", () => {
    expect(whichClaude(() => "/usr/local/bin/claude")).toBe("/usr/local/bin/claude");
  });

  it("returns null when claude is not found", () => {
    expect(whichClaude(() => null)).toBeNull();
  });

  it("looks up exactly 'claude' through the injected which", () => {
    const asked: string[] = [];
    whichClaude((bin) => {
      asked.push(bin);
      return "/opt/claude";
    });
    expect(asked).toEqual(["claude"]);
  });
});

describe("whichCdpCli", () => {
  it("returns the path when use-cdp-cli is found", () => {
    expect(whichCdpCli(() => "/usr/local/bin/use-cdp-cli")).toBe("/usr/local/bin/use-cdp-cli");
  });

  it("returns null when use-cdp-cli is not found", () => {
    expect(whichCdpCli(() => null)).toBeNull();
  });

  it("looks up exactly 'use-cdp-cli' through the injected which", () => {
    const asked: string[] = [];
    whichCdpCli((bin) => {
      asked.push(bin);
      return "/opt/use-cdp-cli";
    });
    expect(asked).toEqual(["use-cdp-cli"]);
  });
});
