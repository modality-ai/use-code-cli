import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileAtomicSync } from "../atomic-write";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atomic-write-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("writeFileAtomicSync", () => {
  it("replaces the file and leaves no temp files", () => {
    const path = join(dir, "state.json");
    writeFileSync(path, "old");
    writeFileAtomicSync(path, '{"s1":"idle"}');
    expect(readFileSync(path, "utf8")).toBe('{"s1":"idle"}');
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("removes the temp file and keeps the target when the rename fails", () => {
    // A non-empty directory at the target path makes rename fail.
    const path = join(dir, "state.json");
    mkdirSync(path);
    writeFileSync(join(path, "keep"), "x");
    expect(() => writeFileAtomicSync(path, "new")).toThrow();
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(readdirSync(path)).toEqual(["keep"]);
  });

  it("applies the requested file mode", () => {
    const path = join(dir, "private.json");
    writeFileAtomicSync(path, "{}", 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
