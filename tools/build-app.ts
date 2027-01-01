import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAC_APP_ID } from "../src/config/constants";
import { CODESIGN_BIN, DU_BIN, ICONUTIL_BIN, SWIFTC_BIN } from "../src/config/macos-bins";
import { WINDOW_HELPER } from "../src/lib/desktop-windows";
import { OCR_HELPER } from "../src/lib/image-text";
import { helperHash, type SwiftHelperSpec } from "../src/lib/swift-helper";
import { buildExe } from "./build-exe";

/**
 * INFO: `bun run build:app` makes release/use-code-cli.app: the Swift shell from mac/, the executable of build:exe and
 * the see helpers, signed for this Mac. It needs the Command Line Tools but no Xcode project.
 * `--id <bundle id> --name <name>` makes a separate app with its own service, for tests.
 */

const APP_NAME = "use-code-cli";
const MIN_MACOS = "14.0";
const SHELL_SOURCES = ["main.swift", "AppDelegate.swift", "PageWindow.swift", "Server.swift", "LinkPolicy.swift", "MainMenu.swift", "MoveApp.swift", "Notifier.swift"];

const SHELL_PROGRAM = "use-code-cli-app";

interface AppInfo {
  id: string;
  name: string;
  version: string;
  buildId: string;
}

export function infoPlist({ id, name, version, buildId }: AppInfo): string {
  const folderUse = "Your sessions and projects read files in this folder.";
  const strings = {
    CFBundleIdentifier: id,
    CFBundleName: name,
    CFBundleDisplayName: name,
    CFBundleExecutable: SHELL_PROGRAM,
    CFBundleIconFile: "AppIcon",
    CFBundlePackageType: "APPL",
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: MIN_MACOS,
    LSApplicationCategoryType: "public.app-category.developer-tools",
    UseCodeCliBuildId: buildId,
    // INFO: macOS shows these texts when the server or a session first opens one of these folders.
    NSDesktopFolderUsageDescription: folderUse,
    NSDocumentsFolderUsageDescription: folderUse,
    NSDownloadsFolderUsageDescription: folderUse,
    NSRemovableVolumesUsageDescription: folderUse,
    NSNetworkVolumesUsageDescription: folderUse,
  };
  const rows = Object.entries(strings).map(([key, value]) => `  <key>${key}</key><string>${Bun.escapeHTML(value)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${rows.join("\n")}
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
`;
}

/**
 * INFO: The arguments for an ad hoc signature with a fixed identity.
 * REASON: An ordinary ad hoc signature is known by its contents. After a rebuild macOS still shows the Screen Recording
 * switch as on, but refuses the app. With this rule the permission survives. The rule checks only the name, so another
 * program on this Mac could sign itself with the same name; an Apple Developer ID closes that.
 */
export function signArgs(path: string, identifier: string): string[] {
  return ["--force", "--sign", "-", "--identifier", identifier, `-r=designated => identifier "${identifier}"`, path];
}

export async function run(cmd: string[]): Promise<void> {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (exit ${code}): ${(stderr || stdout).trim()}`);
}

async function buildHelper(spec: SwiftHelperSpec, stage: string, helpers: string): Promise<string> {
  const sourceDir = join(stage, spec.name);
  mkdirSync(sourceDir);
  const files = Object.entries(spec.sources).map(([file, text]) => {
    writeFileSync(join(sourceDir, file), text);
    return join(sourceDir, file);
  });
  const path = join(helpers, `${spec.name}-${helperHash(Object.values(spec.sources))}`);
  await run([SWIFTC_BIN, "-O", "-target", `arm64-apple-macos${MIN_MACOS}`, "-o", path, ...files]);
  return path;
}

async function buildIcon(root: string, stage: string, resources: string): Promise<void> {
  const iconset = join(stage, "AppIcon.iconset");
  mkdirSync(iconset);
  const drawer = join(stage, "icon");
  await run([SWIFTC_BIN, "-swift-version", "5", "-o", drawer, join(root, "mac", "icon.swift")]);
  await run([drawer, iconset, resources]);
  await run([ICONUTIL_BIN, "-c", "icns", "-o", join(resources, "AppIcon.icns"), iconset]);
}

export async function buildApp(root: string, options: { id?: string; name?: string } = {}): Promise<{ path: string; buildId: string }> {
  const { id = MAC_APP_ID, name = APP_NAME } = options;
  const exe = await buildExe(root);
  const release = join(root, "release");
  const stage = mkdtempSync(join(release, ".build-app-"));
  try {
    const app = join(stage, `${name}.app`);
    const contents = join(app, "Contents");
    const [programs, helpers, resources] = ["MacOS", "Helpers", "Resources"].map((dir) => join(contents, dir)) as [string, string, string];
    for (const dir of [programs, helpers, resources]) mkdirSync(dir, { recursive: true });

    const cli = join(programs, "use-code-cli");
    copyFileSync(exe.path, cli);
    chmodSync(cli, 0o755);
    const shell = join(programs, SHELL_PROGRAM);
    const sources = SHELL_SOURCES.map((file) => join(root, "mac", file));
    const [windows, ocr] = await Promise.all([
      buildHelper(WINDOW_HELPER, stage, helpers),
      buildHelper(OCR_HELPER, stage, helpers),
      buildIcon(root, stage, resources),
      run([SWIFTC_BIN, "-O", "-swift-version", "5", "-target", `arm64-apple-macos${MIN_MACOS}`, "-o", shell, ...sources]),
    ]);
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    writeFileSync(join(contents, "Info.plist"), infoPlist({ id, name, version, buildId: exe.buildId }));

    // REASON: The app's signature covers the programs inside it, so they are signed first.
    for (const [path, suffix] of [[windows, ".see-windows"], [ocr, ".see-ocr"], [cli, ".server"], [app, ""]] as const) {
      await run([CODESIGN_BIN, ...signArgs(path, `${id}${suffix}`)]);
    }
    await run([CODESIGN_BIN, "--verify", "--deep", "--strict", app]);

    // REASON: A server or job may still run from the old app. Renaming keeps its files intact until it ends.
    const path = join(release, `${name}.app`);
    if (existsSync(path)) renameSync(path, join(stage, "old.app"));
    renameSync(app, path);
    return { path, buildId: exe.buildId };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const argument = (flag: string) => {
    const at = process.argv.indexOf(flag);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  try {
    const { path, buildId } = await buildApp(process.cwd(), { id: argument("--id"), name: argument("--name") });
    const size = Bun.spawnSync([DU_BIN, "-sm", path]).stdout.toString().split("\t")[0];
    console.log(`build:app: ${path} (build ${buildId}, ${size} MB)`);
  } catch (error) {
    console.error(`build:app: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
