import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { USER_CONFIG_KEYS, readUserConfig, userConfigStore } from "../../lib/stores/user-config-store";

const DebugArgsSchema = z.object({});

export const debugCommand: CLICommand = {
  name: "debug",
  description: "Print the ~/.use-code-cli/config.json values",
  inputSchema: DebugArgsSchema,
  execute: async () => {
    const config = readUserConfig();
    console.log(`config.json=>${userConfigStore.path()}`);
    for (const key of USER_CONFIG_KEYS) console.log(`config.${key}=>${config[key]}`);
    return { success: true, message: undefined };
  },
  examples: ["use-code-cli debug"],
};
