// Build-time compression helpers for static assets.
//
// Only gzip siblings are generated. The Hono static handler selects them
// explicitly; Brotli is intentionally not produced or served. Older `.br`
// siblings are cleaned up by the builders so they cannot linger on disk.

import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

export const COMPRESSED_SUFFIXES = [".gz"] as const;
export const STALE_COMPRESSED_SUFFIXES = [".gz", ".br"] as const;
export const MIN_COMPRESS_BYTES = 1024;

/** Write a gzip sibling for a static asset; returns false for tiny files. */
export function writeCompressedVariants(file: string, contents?: Buffer): boolean {
  const data = contents ?? readFileSync(file);
  if (data.length < MIN_COMPRESS_BYTES) return false;
  writeFileSync(`${file}.gz`, gzipSync(data, { level: 9 }));
  return true;
}

