import { unquoteAgentBin } from "./agent-command";
import { resolvePath } from "./state-paths";
import { getProjectConfig } from "./stores/project-store";
import { configString } from "./stores/helper/config-string";
import { readUserConfig } from "./stores/user-config-store";
import { whichBinary, type Which } from "./whichBin";

export type AgentBinLayer = "project" | "user-config" | "path" | "none";

interface ResolvedAgentBin {
  bin: string;
  layer: AgentBinLayer;
}

/**
 * INFO: The agent binary is picked in this order: project config →
 * ~/.use-code-cli/config.json → `which claude`. With no `dirName` the
 * project layer is skipped, which gives the machine-wide default.
 */
export function resolveAgentBin(
  dirName?: string,
  which: Which = whichBinary,
): ResolvedAgentBin {
  const projectBin = dirName ? configString(getProjectConfig(dirName).agentBin) : undefined;
  if (projectBin) return { bin: projectBin, layer: "project" };
  const userBin = configString(readUserConfig().agentBin);
  if (userBin) return { bin: userBin, layer: "user-config" };
  const pathBin = which("claude");
  if (pathBin) return { bin: pathBin, layer: "path" };
  return { bin: "", layer: "none" };
}

export const NO_AGENT_MESSAGE =
  "No agent found: install claude, pass --agent-bin, or run `use-code-cli config set agentBin <path>`";

export const AGENT_BIN_LAYER_LABEL: Record<AgentBinLayer, string> = {
  project: "project config",
  "user-config": "use-code-cli config",
  path: "PATH",
  none: "not found",
};

/**
 * REASON: The bin may arrive quoted when its path has spaces, and shellCommandWord adds its own quotes.
 * A bin without a slash is a command name, so it stays bare for the shell to find on PATH.
 */
export function agentExecutable(bin: string, cwd: string): string {
  const executable = unquoteAgentBin(bin);
  return executable.includes("/") ? resolvePath(cwd, executable) : executable;
}
