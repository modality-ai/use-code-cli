import { ZSH_BIN } from "../config/macos-bins";
import { homeDir } from "./state-paths";

const MARK = "__USE_CODE_CLI_PATH__";
const TIMEOUT_MS = 5000;

/** INFO: The PATH between the two marks. A login shell may print other text before and after it. */
export function pathFromShellOutput(output: string): string | undefined {
  const value = output.split(MARK)[1]?.trim();
  return value?.includes("/") ? value : undefined;
}

/** INFO: The usual places of claude, for a shell that gives no answer in time. */
export function fallbackPath(home: string): string {
  return [`${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

/**
 * INFO: The PATH that the user has in a terminal.
 * REASON: macOS starts apps and background services with a short PATH that does not include claude.
 */
export async function loginPath(shell = process.env.SHELL || ZSH_BIN, timeout = TIMEOUT_MS): Promise<string> {
  try {
    const proc = Bun.spawn([shell, "-ilc", `printf '%s' ${MARK}; printenv PATH; printf '%s' ${MARK}`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout,
      killSignal: "SIGKILL",
    });
    // REASON: A program that the shell profile left behind can keep the pipe open after the shell was killed.
    const output = await Promise.race([new Response(proc.stdout).text(), Bun.sleep(timeout + 500).then(() => "")]);
    return pathFromShellOutput(output) ?? fallbackPath(homeDir());
  } catch {
    return fallbackPath(homeDir());
  }
}
