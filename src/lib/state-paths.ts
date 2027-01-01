import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";

/**
 * REASON: Literal /tmp and not os.tmpdir(), which is /var/folders/…/T on macOS: uploads are throwaway and the user
 * chose this path. Callers compare this string form, never a realpath, because /tmp is a symlink to /private/tmp.
 */
export const DEFAULT_UPLOADS_DIR = "/tmp/.use-code-cli/uploads";

let testHome: string | undefined;

function isTempPath(path: string): boolean {
  return [tmpdir(), realpathSync(tmpdir()), "/tmp", "/private/tmp"].some((root) => path.startsWith(`${root}/`));
}

/** INFO: An unset or empty variable means the default dir, which is the live one. macOS also spells it /private/tmp. */
function isLiveUploadsDir(dir: string | undefined): boolean {
  if (!dir) return true;
  return [DEFAULT_UPLOADS_DIR, `/private${DEFAULT_UPLOADS_DIR}`].includes(resolve(dir));
}

/**
 * REASON: Tests must not touch live state, even in late writes after a test restored HOME, so a real HOME or live
 * uploads dir becomes one temp dir per process. A CLAUDE_CONFIG_DIR outside the temp dirs came from the shell or
 * .env and is dropped. The values go on process.env so spawned CLIs inherit them; userInfo() ignores $HOME.
 */
export function isolateTestHome(): void {
  if (process.env.NODE_ENV !== "test") return;
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir !== undefined && !isTempPath(configDir)) delete process.env.CLAUDE_CONFIG_DIR;
  const home = process.env.HOME;
  const isRealHome = !home || home === userInfo().homedir;
  const isLiveUploads = isLiveUploadsDir(process.env.USE_CODE_CLI_UPLOADS_DIR);
  if (!isRealHome && !isLiveUploads) return;
  testHome ??= mkdtempSync(join(tmpdir(), "use-code-cli-test-home-"));
  mkdirSync(join(testHome, ".use-code-cli", "uploads"), { recursive: true });
  if (isRealHome) process.env.HOME = testHome;
  if (isLiveUploads) process.env.USE_CODE_CLI_UPLOADS_DIR = join(testHome, ".use-code-cli", "uploads");
}

/** REASON: $HOME is read before os.homedir(), because Bun's os.homedir() can ignore a HOME changed at runtime. */
export function homeDir(): string {
  isolateTestHome();
  return process.env.HOME || homedir();
}

/** INFO: Only `~` and `~/…` are expanded; another user's home, such as `~bob/bin`, is returned as given. */
function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homeDir(), path.slice(1)) : path;
}

/** REASON: Every path a user can enter goes through this function and not node's resolve(), which keeps `~` as a folder name. */
export function resolvePath(...segments: string[]): string {
  return resolve(...segments.map(expandHome));
}

/** INFO: ~/.use-code-cli, the state dir shared by the CLI and the web server. It follows $HOME. */
export function useCodeCliDir(): string {
  return join(homeDir(), ".use-code-cli");
}

/** INFO: $CLAUDE_CONFIG_DIR, else ~/.claude. It follows $HOME. */
export function claudeDir(): string {
  isolateTestHome();
  return process.env.CLAUDE_CONFIG_DIR ?? join(homeDir(), ".claude");
}
