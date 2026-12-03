import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";

const DebugArgsSchema = z.object({});

export const debugCommand: CLICommand = {
  name: "debug",
  description: "Print environment variables",
  inputSchema: DebugArgsSchema,
  execute: async () => {
    console.log(`GLOBAL_AGENT_BIN=>${process.env.GLOBAL_AGENT_BIN}`);
    console.log(`TUNNEL_HOST_NAME=>${process.env.TUNNEL_HOST_NAME}`);
    return { success: true, message: undefined };
  },
  examples: ["use-code-cli debug"],
};
