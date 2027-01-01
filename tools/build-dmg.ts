import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DITTO_BIN, HDIUTIL_BIN, OSASCRIPT_BIN, XATTR_BIN } from "../src/config/macos-bins";
import { buildApp, run } from "./build-app";

/** INFO: Finder information with only the "has its own icon" mark; the icon itself is .VolumeIcon.icns. */
const CUSTOM_ICON_MARK = `${"00".repeat(8)}04${"00".repeat(23)}`;

const SET_FILE_ICON_JXA = `ObjC.import("AppKit");
function run([icon, file]) {
  const image = $.NSImage.alloc.initWithContentsOfFile(icon);
  if (!$.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, file, 0)) throw new Error("the icon was not set");
}`;

/** REASON: The mark belongs to the mounted volume, and hdiutil does not copy it from the source folder. */
async function markVolumeIcon(image: string, mount: string): Promise<void> {
  await run([HDIUTIL_BIN, "attach", "-nobrowse", "-mountpoint", mount, image]);
  try {
    await run([XATTR_BIN, "-wx", "com.apple.FinderInfo", CUSTOM_ICON_MARK, mount]);
  } finally {
    await run([HDIUTIL_BIN, "detach", "-force", mount]);
  }
}

/**
 * INFO: `bun run build:dmg` makes release/use-code-cli.dmg: a disk image with the Mac app and a link to Applications.
 * The image file and the opened disk have the app's icon. A download drops the icon of the file, not that of the disk.
 * The app has no Apple developer signature, so macOS blocks it on other Macs.
 */
export async function packDmg(app: string, release: string): Promise<string> {
  const name = basename(app, ".app");
  // REASON: macOS refuses to mount a volume on an external disk, where the repo may be.
  const stage = mkdtempSync(join(tmpdir(), "build-dmg-"));
  const image = join(release, `.${name}-${process.pid}.dmg`);
  try {
    const contents = join(stage, "contents");
    mkdirSync(contents);
    await run([DITTO_BIN, app, join(contents, `${name}.app`)]);
    symlinkSync("/Applications", join(contents, "Applications"));
    const icon = join(app, "Contents", "Resources", "AppIcon.icns");
    copyFileSync(icon, join(contents, ".VolumeIcon.icns"));
    const draft = join(stage, "draft.dmg");
    await run([HDIUTIL_BIN, "create", "-volname", name, "-srcfolder", contents, "-format", "UDRW", draft]);
    await markVolumeIcon(draft, join(stage, "mount"));
    await run([HDIUTIL_BIN, "convert", draft, "-format", "UDZO", "-o", image]);
    await run([OSASCRIPT_BIN, "-l", "JavaScript", "-e", SET_FILE_ICON_JXA, icon, image]);
    // REASON: The finished file replaces an older one in one step, so a failed build keeps the old one.
    const path = join(release, `${name}.dmg`);
    renameSync(image, path);
    return path;
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(image, { force: true });
  }
}

if (import.meta.main) {
  try {
    const root = process.cwd();
    const { path: app, buildId } = await buildApp(root);
    const path = await packDmg(app, join(root, "release"));
    console.log(`build:dmg: ${path} (build ${buildId}, ${Math.round(Bun.file(path).size / 1_000_000)} MB)`);
  } catch (error) {
    console.error(`build:dmg: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
