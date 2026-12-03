import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { debugCommand } from "../debug";

const ENV_KEY = "GLOBAL_AGENT_BIN";
const TUNNEL_KEY = "TUNNEL_HOST_NAME";
const originalValue = process.env[ENV_KEY];
const originalTunnelValue = process.env[TUNNEL_KEY];
let logSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
  if (originalValue === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = originalValue;
  if (originalTunnelValue === undefined) delete process.env[TUNNEL_KEY];
  else process.env[TUNNEL_KEY] = originalTunnelValue;
});

describe("debugCommand", () => {
  it("prints the GLOBAL_AGENT_BIN key and raw value", async () => {
    const sentinel = "/tmp/fake-claude";
    process.env[ENV_KEY] = sentinel;
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    const result = await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith(`GLOBAL_AGENT_BIN=>${sentinel}`);
    expect(result).toEqual({ success: true, message: undefined });
  });

  it("prints GLOBAL_AGENT_BIN=>undefined when unset", async () => {
    delete process.env[ENV_KEY];
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith("GLOBAL_AGENT_BIN=>undefined");
  });

  it("prints the TUNNEL_HOST_NAME key and raw value", async () => {
    const sentinel = "tunnel.example.test";
    process.env[TUNNEL_KEY] = sentinel;
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    const result = await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith(`TUNNEL_HOST_NAME=>${sentinel}`);
    expect(result).toEqual({ success: true, message: undefined });
  });

  it("prints TUNNEL_HOST_NAME=>undefined when unset", async () => {
    delete process.env[TUNNEL_KEY];
    logSpy = spyOn(console, "log").mockImplementation(() => {});

    await debugCommand.execute({});

    expect(logSpy).toHaveBeenCalledWith("TUNNEL_HOST_NAME=>undefined");
  });
});
