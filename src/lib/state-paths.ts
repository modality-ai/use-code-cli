import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

let testHome: string | undefined;

function isTempPath(path: string): boolean {
  return [tmpdir(), realpathSync(tmpdir()), "/tmp", "/private/tmp"].some((root) => path.startsWith(`${root}/`));
}

/**
 * Under `bun test`, an unset or real HOME and an unset uploads dir are pointed
 * into one temp dir per process, so late writes (e.g. the pty job registry after
 * a test restored HOME) cannot touch live state. A CLAUDE_CONFIG_DIR outside the
 * temp dirs came from the shell or .env, so it is dropped. Set on process.env so
 * spawned CLIs inherit it. userInfo() ignores $HOME.
 */
export function isolateTestHome(): void {
  if (process.env.NODE_ENV !== "test") return;
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir !== undefined && !isTempPath(configDir)) delete process.env.CLAUDE_CONFIG_DIR;
  const home = process.env.HOME;
  const isRealHome = !home || home === userInfo().homedir;
  if (!isRealHome && process.env.USE_CODE_CLI_UPLOADS_DIR !== undefined) return;
  testHome ??= mkdtempSync(join(tmpdir(), "use-code-cli-test-home-"));
  mkdirSync(join(testHome, ".use-code-cli", "uploads"), { recursive: true });
  if (isRealHome) process.env.HOME = testHome;
  process.env.USE_CODE_CLI_UPLOADS_DIR ??= join(testHome, ".use-code-cli", "uploads");
}

/** The user's home dir, honoring runtime HOME overrides (Bun os.homedir() can ignore them). */
export function homeDir(): string {
  isolateTestHome();
  return process.env.HOME || homedir();
}

/** Shared use-code-cli state dir: ~/.use-code-cli (HOME-aware). */
export function useCodeCliDir(): string {
  return join(homeDir(), ".use-code-cli");
}

/** Claude config dir: $CLAUDE_CONFIG_DIR or ~/.claude (HOME-aware). */
export function claudeDir(): string {
  isolateTestHome();
  return process.env.CLAUDE_CONFIG_DIR ?? join(homeDir(), ".claude");
}
