import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscriptTail } from "../transcript-tail";
import { inTurn } from "./named-cases";

const dir = mkdtempSync(join(tmpdir(), "transcript-tail-"));
const path = join(dir, "transcript.jsonl");
const line = (text: string) => JSON.stringify({ type: "user", message: { content: text } });

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readTranscriptTail", () => {
  it("everything first, then only appended entries, from an empty file too", () => inTurn({
    "returns all entries first, then only appended entries with file-wide ids": () => {
      writeFileSync(path, `${line("one")}\n${line("two")}\n`);
      const first = readTranscriptTail(path);
      expect(first.append).toBe(false);
      expect(first.entries.map((e) => e.text)).toEqual(["one", "two"]);
      expect(first.entries.map((e) => e.id)).toEqual([0, 1]);
      expect(first.state.lineCount).toBe(2);

      writeFileSync(path, `${line("one")}\n${line("two")}\n${line("three")}\n`);
      const second = readTranscriptTail(path, first.state);
      expect(second.append).toBe(true);
      expect(second.entries.map((e) => e.text)).toEqual(["three"]);
      expect(second.entries.map((e) => e.id)).toEqual([2]);
      expect(second.state.lineCount).toBe(3);
    },
    "handles an empty file and a later first line": () => {
      writeFileSync(path, "");
      const first = readTranscriptTail(path);
      expect(first.append).toBe(false);
      expect(first.entries).toEqual([]);
      expect(first.state.offset).toBe(0);
      expect(first.state.lineCount).toBe(0);

      writeFileSync(path, `${line("hello")}\n`);
      const second = readTranscriptTail(path, first.state);
      expect(second.append).toBe(true);
      expect(second.entries.map((e) => e.text)).toEqual(["hello"]);
      expect(second.entries[0]!.id).toBe(0);
    },
  }));

  it("carries a partial trailing line until it completes", () => {
    const full = line("second");
    const cut = Math.floor(full.length / 2);
    writeFileSync(path, `${line("first")}\n${full.slice(0, cut)}`);
    const first = readTranscriptTail(path);
    expect(first.append).toBe(false);
    expect(first.entries.map((e) => e.text)).toEqual(["first"]);
    expect(first.state.pending.length).toBeGreaterThan(0);

    writeFileSync(path, `${line("first")}\n${full}\n`);
    const second = readTranscriptTail(path, first.state);
    expect(second.append).toBe(true);
    expect(second.entries.map((e) => e.text)).toEqual(["second"]);
    expect(second.entries[0]!.id).toBe(1);
    expect(second.state.pending.length).toBe(0);
  });

  it("reads all again after a truncation or a rotation", () => inTurn({
    "full-resyncs after truncation": () => {
      writeFileSync(path, `${line("a")}\n${line("b")}\n`);
      const first = readTranscriptTail(path);
      expect(first.entries).toHaveLength(2);

      writeFileSync(path, `${line("only")}\n`);
      const second = readTranscriptTail(path, first.state);
      expect(second.append).toBe(false);
      expect(second.entries.map((e) => e.text)).toEqual(["only"]);
      expect(second.entries[0]!.id).toBe(0);
      expect(second.state.lineCount).toBe(1);
    },
    "full-resyncs after rotation": () => {
      writeFileSync(path, `${line("old")}\n`);
      const first = readTranscriptTail(path);
      expect(first.entries.map((e) => e.text)).toEqual(["old"]);

      const replacement = join(dir, "replacement.jsonl");
      writeFileSync(replacement, `${line("new")}\n${line("newer")}\n`);
      renameSync(replacement, path);

      const second = readTranscriptTail(path, first.state);
      expect(second.append).toBe(false);
      expect(second.entries.map((e) => e.text)).toEqual(["new", "newer"]);
      expect(second.entries.map((e) => e.id)).toEqual([0, 1]);
    },
  }));
});
