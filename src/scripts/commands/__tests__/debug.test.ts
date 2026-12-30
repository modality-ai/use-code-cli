import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugCommand } from "../debug";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const ENV_KEY = "GLOBAL_AGENT_BIN";
const TUNNEL_KEY = "TUNNEL_HOST_NAME";
const originalValue = process.env[ENV_KEY];
const originalTunnelValue = process.env[TUNNEL_KEY];
let logSpy: ReturnType<typeof spyOn> | undefined;

// debug reads ~/.use-code-cli/config.json; point HOME at a temp dir so the real one is never read.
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
  if (originalValue === undefined) testEnv.unset(ENV_KEY);
  else testEnv.set(ENV_KEY, originalValue);
  if (originalTunnelValue === undefined) testEnv.unset(TUNNEL_KEY);
  else testEnv.set(TUNNEL_KEY, originalTunnelValue);
});

describe("debugCommand", () => {
  it("prints each environment key with its raw value, or undefined", async () => {
    await named("prints the GLOBAL_AGENT_BIN key and raw value", async () => {
      const sentinel = "/tmp/fake-claude";
      testEnv.set(ENV_KEY, sentinel);
      logSpy = spyOn(console, "log").mockImplementation(() => {});

      const result = await debugCommand.execute({});

      expect(logSpy).toHaveBeenCalledWith(`GLOBAL_AGENT_BIN=>${sentinel}`);
      expect(result).toEqual({ success: true, message: undefined });
    });
    logSpy?.mockRestore();
    await named("prints GLOBAL_AGENT_BIN=>undefined when unset", async () => {
      testEnv.unset(ENV_KEY);
      logSpy = spyOn(console, "log").mockImplementation(() => {});

      await debugCommand.execute({});

      expect(logSpy).toHaveBeenCalledWith("GLOBAL_AGENT_BIN=>undefined");
    });
    logSpy?.mockRestore();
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
    writeFileSync(join(home, ".use-code-cli", "config.json"), JSON.stringify({ agentBin: "/file/claude" }));
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith(`config.json=>${join(home, ".use-code-cli", "config.json")}`);
    expect(logSpy).toHaveBeenCalledWith("config.agentBin=>/file/claude");
  });
});
