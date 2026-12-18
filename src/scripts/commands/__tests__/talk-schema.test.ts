import { describe, expect, it } from "bun:test";
import { talkCommand } from "../talk";

describe("TalkArgsSchema", () => {
  it("accepts a basic talk payload", () => {
    const parsed: any = talkCommand.inputSchema!.parse({ target: "s1", message: "hi" });
    expect(parsed.target).toBe("s1");
    expect(parsed.message).toBe("hi");
  });

  it("has no image flag: attachments ride in the message", () => {
    const parsed: any = talkCommand.inputSchema!.parse({
      target: "s1",
      message: "hi",
      image: "/tmp/.use-code-cli/uploads/x.png",
    });
    expect(parsed.image).toBeUndefined();
  });
});
