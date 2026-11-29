import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";

const DebugArgsSchema = z.object({});

export const debugCommand: CLICommand = {
  name: "debug",
  description: "Print the GLOBAL_AGENT_BIN environment variable",
  inputSchema: DebugArgsSchema,
  execute: async () => {
    console.log(`GLOBAL_AGENT_BIN=>${process.env.GLOBAL_AGENT_BIN}`);
    return { success: true, message: undefined };
  },
  examples: ["use-code-cli debug"],
};
