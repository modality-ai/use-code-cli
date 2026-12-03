import { homedir } from "node:os";
import { join } from "node:path";

/** The user's home dir, honoring runtime HOME overrides (Bun os.homedir() can ignore them). */
export function homeDir(): string {
  return process.env.HOME || homedir();
}

/** Shared use-code-cli state dir: ~/.use-code-cli (HOME-aware). */
export function useCodeCliDir(): string {
  return join(homeDir(), ".use-code-cli");
}

/** Claude config dir: $CLAUDE_CONFIG_DIR or ~/.claude (HOME-aware). */
export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homeDir(), ".claude");
}
