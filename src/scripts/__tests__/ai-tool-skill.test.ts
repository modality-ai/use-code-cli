import { describe, expect, it, spyOn } from "bun:test";
import * as scripts from "../index";
import { aiTool } from "../index";

describe("aiTool Counter execution", () => {
  it("treats default commands like an empty invocation", async () => {
    // src/runner/__tests__/web-page.test.ts installs a module-scope spy on
    // aiTool.execute; reset it so this test exercises the real implementation.
    const spy = spyOn(scripts.aiTool, "execute");
    spy.mockRestore();

    const result = await aiTool.execute({
      method: "use-code-cli",
      _ctx: { command: "skill", method: "use-code-cli" },
    } as any);
    expect(result).toBeUndefined();
  });
});
