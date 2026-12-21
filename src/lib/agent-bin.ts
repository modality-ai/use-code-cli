import { getProjectConfig } from "./project-store";
import { whichBinary, type Which } from "./whichBin";

export function resolveProjectAgentBin(
  dirName: string,
  which: Which = whichBinary,
): string {
  const storedAgentBin = getProjectConfig(dirName).agentBin;
  const globalAgentBin = process.env.GLOBAL_AGENT_BIN?.trim();
  return storedAgentBin?.trim()
    ? storedAgentBin
    : globalAgentBin || which("claude") || "";
}
