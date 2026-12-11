import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSize } from "../image-size";

const dir = mkdtempSync(join(tmpdir(), "image-size-"));
const file = (name: string, hex: string) => {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(hex.replace(/\s/g, ""), "hex"));
  return path;
};

describe("imageSize", () => {
  it("reads PNG IHDR and walks JPEG segments to the frame; other formats and missing files are undefined", () => {
    const png = file("a.png", "89504e470d0a1a0a 0000000d 49484452 00000003 00000002 0806000000");
    // SOI, APP0 (skipped), a fill byte, DHT (C4: not a frame), then a progressive SOF2 carrying 480x640.
    const jpeg = file(
      "b.jpg",
      "ffd8 ffe0 0010 4a46494600 0101 00 0001 0001 0000" +
        " ff ffc4 0005 000000" +
        " ffc2 000b 08 01e0 0280 03 0122 00 0000",
    );
    const gif = file("c.gif", "474946383961 0100 0100 000000");
    expect([imageSize(png), imageSize(jpeg), imageSize(gif), imageSize(join(dir, "missing.png"))]).toEqual([
      { width: 3, height: 2 },
      { width: 640, height: 480 },
      undefined,
      undefined,
    ]);
  });
});
