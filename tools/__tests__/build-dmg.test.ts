import { afterAll, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HDIUTIL_BIN, XATTR_BIN } from "../../src/config/macos-bins";
import { packDmg } from "../build-dmg";

const dir = mkdtempSync(join(tmpdir(), "ucc-build-dmg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it.skipIf(process.platform !== "darwin")("the disk image holds the app and a link to Applications, has the icon of the app, and replaces an older image", async () => {
  const app = join(dir, "Small.app");
  mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
  copyFileSync("/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns", join(app, "Contents", "Resources", "AppIcon.icns"));
  writeFileSync(join(app, "Contents", "Info.plist"), "info");
  writeFileSync(join(dir, "Small.dmg"), "older image");
  const image = await packDmg(app, dir);
  expect(readdirSync(dir).sort()).toEqual(["Small.app", "Small.dmg"]);

  // INFO: Byte 8 of the Finder information is 04 when a file or disk has its own icon.
  const hasIcon = (path: string) => Bun.spawnSync([XATTR_BIN, "-px", "com.apple.FinderInfo", path]).stdout.toString().split(/\s+/)[8] === "04";
  expect(hasIcon(image)).toBe(true);
  const mount = mkdtempSync(join(dir, "mount-"));
  expect(Bun.spawnSync([HDIUTIL_BIN, "attach", "-nobrowse", "-readonly", "-mountpoint", mount, image]).exitCode).toBe(0);
  try {
    expect(readFileSync(join(mount, "Small.app", "Contents", "Info.plist"), "utf8")).toBe("info");
    expect(hasIcon(mount)).toBe(true);
    expect(readlinkSync(join(mount, "Applications"))).toBe("/Applications");
  } finally {
    Bun.spawnSync([HDIUTIL_BIN, "detach", "-force", mount]);
  }
}, 60_000);
