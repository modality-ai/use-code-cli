import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { debugCommand } from "../debug";

const ENV_KEY = "GLOBAL_AGENT_BIN";
const originalValue = process.env[ENV_KEY];
let logSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
  if (originalValue === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = originalValue;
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
});
