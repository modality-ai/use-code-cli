import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { COMPRESSED_SUFFIXES, MIN_COMPRESS_BYTES, writeCompressedVariants } from "../compress-static";
import { inTurn } from "../../src/lib/__tests__/named-cases";

const dir = mkdtempSync(join(tmpdir(), "compress-static-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("writeCompressedVariants", () => {
  test("a gzip sibling that round-trips, for files worth it only", () => inTurn({
    "writes only a gzip sibling that round-trips": () => {
      const file = join(dir, "chunk.js");
      const data = Buffer.from("x".repeat(MIN_COMPRESS_BYTES * 4));
      writeFileSync(file, data);

      expect(COMPRESSED_SUFFIXES).toEqual([".gz"]);
      expect(writeCompressedVariants(file)).toBe(true);
      for (const suffix of COMPRESSED_SUFFIXES) {
        expect(readFileSync(file + suffix).length).toBeLessThan(data.length);
      }
      expect(gunzipSync(readFileSync(file + ".gz"))).toEqual(data);
      expect(() => readFileSync(file + ".br")).toThrow();
    },
    "skips files below the threshold": () => {
      const file = join(dir, "tiny.js");
      writeFileSync(file, "x");

      expect(writeCompressedVariants(file)).toBe(false);
      expect(() => readFileSync(file + ".gz")).toThrow();
      expect(() => readFileSync(file + ".br")).toThrow();
    },
  }));
});
