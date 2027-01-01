import { BASH_BIN } from "../config/macos-bins";
import { resolveAgentBin } from "./agent-bin";
import { unquoteAgentBin } from "./agent-command";
import { resolvePath } from "./state-paths";

/** INFO: "unknown" means that the shell gave no clear answer; nobody may be told that the agent is missing then. */
export type AgentLookup = "found" | "missing" | "unknown";

const SHELL_TIMEOUT_MS = 8000;
const NOT_KNOWN = 3;
/** REASON: The name is an argument ($1) and never part of this text, so it cannot run as a command. */
const ASK_SHELL = `if command -v -- "$1" >/dev/null 2>&1; then exit 0; else exit ${NOT_KNOWN}; fi`;

/** INFO: Asks the same login shell that starts sessions, which also knows the user's aliases and functions. */
export async function askShell(name: string, path: string, timeout = SHELL_TIMEOUT_MS): Promise<AgentLookup> {
  try {
    const proc = Bun.spawn([Bun.which("bash", { PATH: path }) ?? BASH_BIN, "-lic", ASK_SHELL, "bash", name], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout, killSignal: "SIGKILL",
      env: { ...process.env, PATH: path },
    });
    const code = await proc.exited;
    return code === 0 ? "found" : code === NOT_KNOWN ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

/** INFO: Tells whether a session can start the configured agent, or claude, with the given PATH. */
export async function lookUpAgent(path: string, ask: (name: string, path: string) => Promise<AgentLookup> = askShell): Promise<AgentLookup> {
  const which = (bin: string) => Bun.which(bin, { PATH: path });
  const word = unquoteAgentBin(resolveAgentBin(undefined, which).bin);
  if (!word) return "missing";
  if (!word.includes("/")) return which(word) ? "found" : ask(word, path);
  // REASON: A relative path starts at the folder of each project, so it has no single answer.
  if (!/^(\/|~\/)/.test(word)) return "unknown";
  return which(resolvePath(word)) ? "found" : "missing";
}
