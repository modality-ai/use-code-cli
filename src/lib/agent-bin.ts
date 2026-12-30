import { getProjectConfig } from "./stores/project-store";
import { configString } from "./stores/helper/config-string";
import { readUserConfig } from "./stores/user-config-store";
import { whichBinary, type Which } from "./whichBin";

export type AgentBinLayer = "project" | "env" | "user-config" | "path" | "none";

interface ResolvedAgentBin {
  bin: string;
  layer: AgentBinLayer;
}

/**
 * Pick the agent binary. Order: project config → GLOBAL_AGENT_BIN →
 * ~/.use-code-cli/config.json → `which claude`. The env var beats the file
 * because it is an explicit per-process override. With no `dirName` the
 * project layer is skipped (the machine-wide default).
 */
export function resolveAgentBin(
  dirName?: string,
  which: Which = whichBinary,
): ResolvedAgentBin {
  const projectBin = dirName ? configString(getProjectConfig(dirName).agentBin) : undefined;
  if (projectBin) return { bin: projectBin, layer: "project" };
  const envBin = process.env.GLOBAL_AGENT_BIN?.trim();
  if (envBin) return { bin: envBin, layer: "env" };
  const userBin = configString(readUserConfig().agentBin);
  if (userBin) return { bin: userBin, layer: "user-config" };
  const pathBin = which("claude");
  if (pathBin) return { bin: pathBin, layer: "path" };
  return { bin: "", layer: "none" };
}

export const AGENT_BIN_LAYER_LABEL: Record<AgentBinLayer, string> = {
  project: "project config",
  env: "GLOBAL_AGENT_BIN",
  "user-config": "use-code-cli config",
  path: "PATH",
  none: "not found",
};
