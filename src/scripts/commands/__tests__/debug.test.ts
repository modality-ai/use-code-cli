import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugCommand } from "../debug";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const TUNNEL_KEY = "TUNNEL_HOST_NAME";
const originalTunnelValue = process.env[TUNNEL_KEY];
let logSpy: ReturnType<typeof spyOn> | undefined;

// REASON: The debug command reads ~/.use-code-cli/config.json, so HOME is a temp dir to keep the real file out of the test.
const home = mkdtempSync(join(tmpdir(), "use-code-cli-debug-"));
const originalHome = process.env.HOME;

beforeAll(() => {
  testEnv.set("HOME", home);
});

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
});

afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
  if (originalTunnelValue === undefined) testEnv.unset(TUNNEL_KEY);
  else testEnv.set(TUNNEL_KEY, originalTunnelValue);
});

describe("debugCommand", () => {
  it("prints TUNNEL_HOST_NAME with its raw value, or undefined", async () => {
    await named("prints the TUNNEL_HOST_NAME key and raw value", async () => {
      const sentinel = "tunnel.example.test";
      testEnv.set(TUNNEL_KEY, sentinel);
      logSpy = spyOn(console, "log").mockImplementation(() => {});

      const result = await debugCommand.execute({});

      expect(logSpy).toHaveBeenCalledWith(`TUNNEL_HOST_NAME=>${sentinel}`);
      expect(result).toEqual({ success: true, message: undefined });
    });
    logSpy?.mockRestore();
    await named("prints TUNNEL_HOST_NAME=>undefined when unset", async () => {
      testEnv.unset(TUNNEL_KEY);
      logSpy = spyOn(console, "log").mockImplementation(() => {});

      await debugCommand.execute({});

      expect(logSpy).toHaveBeenCalledWith("TUNNEL_HOST_NAME=>undefined");
    });
  });

  it("prints the config.json path and each config key", async () => {
    mkdirSync(join(home, ".use-code-cli"), { recursive: true });
    writeFileSync(join(home, ".use-code-cli", "config.json"), JSON.stringify({ agentBin: "/file/claude", sddDir: "~/sdd" }));
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith(`config.json=>${join(home, ".use-code-cli", "config.json")}`);
    expect(logSpy).toHaveBeenCalledWith("config.agentBin=>/file/claude");
    expect(logSpy).toHaveBeenCalledWith("config.sddDir=>~/sdd");
  });
});
