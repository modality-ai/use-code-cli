import { describe, expect, it, jest } from "bun:test";
import { Readable } from "node:stream";
import {
  MESSAGE_SEPARATOR,
  preprocessTalkArgv,
  readStdinMessage,
  readStdinMessageOrUndefined,
} from "../talk-argv";
import { inTurn } from "./named-cases";

describe("readStdinMessage", () => {
  it("readStdinMessage reads the whole pipe, and fails fast when it never closes", () => inTurn({
    "reads the full piped message and trims one trailing newline": async () => {
      const stream = Readable.from(["hello ", "long message\n"]);
      expect(await readStdinMessage(stream, 1000)).toBe("hello long message");
    },
    "fails fast when the piped stdin never closes": async () => {
      jest.useFakeTimers();
      try {
        const neverEnding = new Readable({ read() {} });
        neverEnding.push("partial message");
        const pending = readStdinMessage(neverEnding, 100);
        jest.advanceTimersByTime(100);
        await expect(pending).rejects.toThrow("stdin did not close within 100ms.");
      } finally {
        jest.useRealTimers();
      }
    },
  }));
});

describe("readStdinMessageOrUndefined", () => {
  it("readStdinMessageOrUndefined: the text, or no message from a terminal, blank or held-open stdin", () => inTurn({
    "returns the piped text with the trailing newline trimmed": async () => {
      const stream = Readable.from(["line one\nline ", "two\n"]);
      expect(await readStdinMessageOrUndefined(stream, 1000)).toBe("line one\nline two");
    },
    "reports a terminal as no message": async () => {
      const tty = Object.assign(new Readable({ read() {} }), { isTTY: true });
      expect(await readStdinMessageOrUndefined(tty, 100)).toBeUndefined();
    },
    "reports blank input as no message": async () => {
      expect(await readStdinMessageOrUndefined(Readable.from(["  \n"]), 1000)).toBeUndefined();
    },
    "reports a held-open stdin as no message instead of hanging forever": async () => {
      jest.useFakeTimers();
      try {
        const neverEnding = new Readable({ read() {} });
        neverEnding.push("x");
        const pending = readStdinMessageOrUndefined(neverEnding, 50);
        jest.advanceTimersByTime(50);
        expect(await pending).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    },
  }));
});

describe("preprocessTalkArgv", () => {
  it("the --- tail is one verbatim message, also for talk-to-all", () => inTurn({
    "joins the --- tail into one verbatim message": async () => {
      const { argv, error } = await preprocessTalkArgv([
        "talk",
        "james",
        MESSAGE_SEPARATOR,
        "line one",
        MESSAGE_SEPARATOR,
        "more",
      ]);
      expect(error).toBeUndefined();
      expect(argv).toEqual(["talk", "james", "--message=line one --- more"]);
    },
    "preprocesses talk-to-all messages after --- like talk": async () => {
      const { argv, error } = await preprocessTalkArgv([
        "talk-to-all",
        MESSAGE_SEPARATOR,
        "ship",
        MESSAGE_SEPARATOR,
        "it",
      ]);
      expect({ argv, error }).toEqual({
        argv: ["talk-to-all", "--message=ship --- it"],
        error: undefined,
      });
    },
  }));

  it("reports a held-open stdin as a clear error instead of hanging", async () => {
    const neverEnding = new Readable({ read() {} });
    neverEnding.push("x");
    const originalStdin = process.stdin;
    // readStdinMessage checks the stream's isTTY (process.stdin by default),
    // so the stub must look non-TTY for the read to be attempted at all.
    Object.defineProperty(process, "stdin", {
      value: Object.assign(neverEnding, { isTTY: false }),
      configurable: true,
    });
    jest.useFakeTimers();
    try {
      const pending = preprocessTalkArgv(["talk", "james", MESSAGE_SEPARATOR], 100);
      jest.advanceTimersByTime(100);
      const { error } = await pending;
      expect(error).toContain("Could not read the message from stdin");
      expect(error).toContain("stdin did not close within");
    } finally {
      jest.useRealTimers();
      Object.defineProperty(process, "stdin", {
        value: originalStdin,
        configurable: true,
      });
    }
  });
});
