import { getProjectConfig } from "./project-store";

export function resolveProjectAgentBin(
  dirName: string,
  which: (bin: string) => string | null = (bin) => Bun.which(bin) ?? null,
): string {
  const storedAgentBin = getProjectConfig(dirName).agentBin;
  const globalAgentBin = process.env.GLOBAL_AGENT_BIN?.trim();
  return storedAgentBin?.trim()
    ? storedAgentBin
    : globalAgentBin || which("claude") || "";
}
