import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { selfCommand, selfProgramOf, type SelfProgram } from "../../../lib/self-command";
import { registry } from "../../registry";

const PROGRAMS: SelfProgram[] = ["server", "pty-host", "send-hold-host"];

describe("selfCommand", () => {
  it("runs the .ts script in a repo, and the .js script in a dist/ install", () => {
    const repo = { compiled: false, root: "/repo/src", exists: (path: string) => path.endsWith(".ts") };
    expect(selfCommand("server", [], repo)).toEqual([process.execPath, "/repo/src/runner/server.ts"]);
    const dist = { compiled: false, root: "/repo/dist", exists: () => false };
    expect(selfCommand("pty-host", ["a log", ""], dist)).toEqual([process.execPath, "/repo/dist/scripts/pty-host.js", "a log", ""]);
  });

  it("finds every script of this checkout by default", () => {
    for (const program of PROGRAMS) expect(existsSync(selfCommand(program)[1]!)).toBe(true);
  });

  it("starts the executable itself with a hidden subcommand when compiled", () => {
    expect(selfCommand("send-hold-host", ["42"], { compiled: true })).toEqual([process.execPath, "__send-hold-host", "42"]);
  });

  it("hidden subcommands map back to their program and are not commands", () => {
    for (const program of PROGRAMS) {
      const [, hidden] = selfCommand(program, [], { compiled: true });
      expect(selfProgramOf(hidden)).toBe(program);
      expect(registry.all.some((command) => command.name === hidden || command.name === program)).toBe(false);
    }
    expect([undefined, "start", "server", "__other"].map(selfProgramOf)).toEqual([undefined, undefined, undefined, undefined]);
  });
});
