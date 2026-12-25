import { describe, expect, it } from "bun:test";
import { PALETTE_COMMANDS, findPaletteCommand, matchCommand, subCommand } from "../palette-commands";

const info = PALETTE_COMMANDS[0]!;

describe("PALETTE_COMMANDS", () => {
  it("ships only session-info in this phase", () => {
    expect(PALETTE_COMMANDS.map((c) => c.id)).toEqual(["session-info"]);
    expect(info.cli).toBe("use-code-cli session");
    expect(subCommand(info)).toBe("session");
  });

  it("finds a command by id, and nothing for an unknown id", () => {
    expect(findPaletteCommand("session-info")).toBe(info);
    expect(findPaletteCommand("session-stop")).toBeUndefined();
  });
});

describe("matchCommand", () => {
  it.each(["se", "ses", "session", "SESSION", "  ses  ", "info", "Info", "pid", "sessionid", "transcript", "workspace", "use-code-cli s", "use-code-cli session", "use"])(
    "matches %p",
    (q) => {
      expect(matchCommand(q, info)).not.toBeNull();
    },
  );

  it.each(["", " ", "s", "S", "i", "ion", "1545", "xyz", "code", "nfo", "session x", "use-code-cli x", "sessions"])(
    "does not match %p",
    (q) => {
      expect(matchCommand(q, info)).toBeNull();
    },
  );

  it("underlines only the typed letters of the sub-command", () => {
    expect(matchCommand("se", info)).toEqual({ hit: [0, 2] });
    expect(matchCommand("ses", info)).toEqual({ hit: [0, 3] });
    expect(matchCommand("SESSION", info)).toEqual({ hit: [0, 7] });
    expect(matchCommand("use-code-cli s", info)).toEqual({ hit: [0, 1] });
    expect(matchCommand("use-code-cli sess", info)).toEqual({ hit: [0, 4] });
  });

  it("does not underline a match that came from another word", () => {
    expect(matchCommand("info", info)).toEqual({ hit: null });
    expect(matchCommand("pid", info)).toEqual({ hit: null });
    expect(matchCommand("use-code", info)).toEqual({ hit: null });
    expect(matchCommand("use-code-cli ", info)).toEqual({ hit: null });
  });
});
