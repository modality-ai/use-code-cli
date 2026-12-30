import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OUTPUT_MAX_BYTES, OutputCleaner, OutputReader, taskFile } from "../shell-files";
import { eachCase } from "./named-cases";
import { SID, shellSession } from "./shell-session";

let s: ReturnType<typeof shellSession>;
beforeEach(() => { s = shellSession(); });
afterEach(() => s.end());

it("only a normal file in a tasks folder of the project counts", () => {
  const good = s.taskPath("ok1");
  writeFileSync(good, "x");
  const elsewhere = join(s.root, SID, "tasks");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "ok1.output"), "x");
  mkdirSync(s.taskPath("folder"));
  writeFileSync(join(s.temp, SID, "note.output"), "x");
  writeFileSync(join(s.temp, SID, "tasks", "note.txt"), "x");
  const linked = "44444444-4444-4444-8444-444444444444";
  symlinkSync(join(s.root, SID), join(s.temp, linked));
  eachCase<[string, boolean]>({
    "a task file": [good, true],
    "of another place": [join(elsewhere, "ok1.output"), false],
    "in a linked session folder": [join(s.temp, linked, "tasks", "ok1.output"), false],
    "a folder": [s.taskPath("folder"), false],
    "beside the tasks folder": [join(s.temp, SID, "note.output"), false],
    "another kind of file": [join(s.temp, SID, "tasks", "note.txt"), false],
    "missing": [s.taskPath("none"), false],
  }, ([path, ok]) => expect(taskFile(path, s.project)).toBe(ok ? path : null));
  expect(taskFile(good, "-another-project")).toBeNull();
});

describe("OutputCleaner", () => {
  /** What the page shows after these chunks. */
  const shown = (chunks: string[]) => {
    const cleaner = new OutputCleaner();
    return chunks.reduce((text, chunk) => {
      const { text: add, back } = cleaner.add(chunk);
      return text.slice(0, text.length - back) + add;
    }, "");
  };

  it("removes colour codes and keeps the last version of a line, however the output is cut into chunks", () => {
    eachCase<[string, string]>({
      "colours": ["\x1b[1;32mgreen\x1b[0m é\n", "green é\n"],
      "a link and a window title": ["\x1b]8;;http://x\x1b\\link\x1b]8;;\x07 \x1b]0;title\x07end", "link end"],
      "other codes": ["\x1b(Ba\x1b7b\x1b=c\x1bPq#0\x1b\\d\b\x00", "abcd"],
      "a progress bar": ["get\n 1%\r 50%\r\x1b[K100%\ndone\n", "get\n100%\ndone\n"],
      "a shorter last version": ["12345\r12\n", "12\n"],
      "Windows line ends": ["one\r\ntwo\r\r\n", "one\ntwo\n"],
      "a \\r at the very end hides nothing yet": ["50%\r", "50%"],
      "tabs stay": ["a\tb", "a\tb"],
    }, ([raw, want]) => {
      expect(shown([raw])).toBe(want);
      expect(shown([...raw])).toBe(want);
      for (let i = 1; i < raw.length; i++) expect(shown([raw.slice(0, i), raw.slice(i)])).toBe(want);
    });
  });

  it("an escape code that never ends does not hold the output back for good", () => {
    expect(shown(["\x1b]0;" + "x".repeat(5_000), "\nnext"])).toEndWith("\nnext");
  });
});

describe("OutputReader", () => {
  const open = (text: string | Buffer) => {
    const path = s.taskPath("t1");
    writeFileSync(path, text);
    return { path, reader: new OutputReader(path) };
  };

  it("sends all of it first, then only what is new, whole characters only", () => {
    const { path, reader } = open("one\n");
    expect(reader.read()).toEqual({ text: "one\n", back: 0, cut: false, reset: true });
    expect(reader.read()).toBeNull();
    const bytes = Buffer.from("né🎉\n");
    for (const byte of bytes) appendFileSync(path, Buffer.from([byte]));
    expect(reader.read()).toEqual({ text: "né🎉\n", back: 0, cut: false, reset: false });
    let text = "";
    for (const byte of bytes) { appendFileSync(path, Buffer.from([byte])); text += reader.read()!.text; }
    expect(text).toBe("né🎉\n");
    reader.close();
  });

  it("starts with the last part of a large file, at a line, else at a character", () => {
    const line = "0123456789é\n";
    const long = open(line.repeat(OUTPUT_MAX_BYTES / 8)).reader.read()!;
    expect([long.cut, long.reset, long.text.startsWith(line), long.text.endsWith(line)]).toEqual([true, true, true, true]);
    expect(Buffer.byteLength(long.text)).toBeLessThanOrEqual(OUTPUT_MAX_BYTES);
    expect(open("é".repeat(OUTPUT_MAX_BYTES) + "x").reader.read()!.text).toMatch(/^é+x$/);
  });

  it("too much at once, a shorter file or another file: all is replaced", () => {
    const { path, reader } = open("one\n");
    reader.read();
    appendFileSync(path, "y\n".repeat(OUTPUT_MAX_BYTES));
    expect(reader.read()).toMatchObject({ reset: true, cut: true });
    writeFileSync(path, "short\n");
    expect(reader.read()).toEqual({ text: "short\n", back: 0, cut: false, reset: true });
    writeFileSync(path + ".new", "longer than before\n");
    renameSync(path + ".new", path);
    expect(reader.read()).toEqual({ text: "longer than before\n", back: 0, cut: false, reset: true });
    reader.close();
  });

  it("still reads the last words of a file that is removed; Claude Code's own last line is left out", () => {
    const { path, reader } = open("one\n");
    reader.read();
    appendFileSync(path, "last\n\n[exited with code 3]\n");
    rmSync(path);
    expect(reader.read()).toMatchObject({ text: "last\n", reset: false });
    expect(reader.open).toBe(true);
    reader.close();
    expect(open("\n[killed]\n").reader.read()!.text).toBe("");
  });

  it("a link, or no file, is not read", () => {
    const link = s.taskPath("link");
    symlinkSync(s.transcript, link);
    for (const path of [link, s.taskPath("none")]) {
      const reader = new OutputReader(path);
      expect([reader.read(), reader.open]).toEqual([null, false]);
    }
  });
});
