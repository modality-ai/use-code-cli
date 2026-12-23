import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { AGENT_BIN_LAYER_LABEL, resolveAgentBin } from "../../lib/agent-bin";
import { ACTION_DESCRIPTION, configFail, parseConfigVerb, type ConfigResult } from "../../lib/config-verbs";
import {
  USER_CONFIG_KEYS,
  readUserConfig,
  setUserConfigAsync,
  unsetUserConfigAsync,
  userConfigPath,
} from "../../lib/user-config";

const ConfigArgsSchema = z.object({
  action: z.string().optional().describe(ACTION_DESCRIPTION),
  key: z.string().min(1).optional().describe(`Config key (${USER_CONFIG_KEYS.join(", ")})`),
  value: z.string().optional().describe("New value, for set"),
});

type ConfigArgs = z.infer<typeof ConfigArgsSchema>;

const USAGE = "Usage: use-code-cli config get <key> | set <key> <value> | get-all | unset <key>";

/** The stored values plus the machine-wide agentBin actually in effect. */
function getAll(): ConfigResult {
  const path = userConfigPath();
  const config = readUserConfig();
  const effective = resolveAgentBin();
  const lines = [path];
  for (const key of USER_CONFIG_KEYS) {
    lines.push(`  ${key.padEnd(9)} ${config[key]?.trim() || "—"}`);
  }
  lines.push(
    `Effective agentBin: ${effective.bin || "—"} (from ${AGENT_BIN_LAYER_LABEL[effective.layer]}; a project config overrides it)`,
  );
  return {
    success: true,
    message: lines.join("\n"),
    data: { path, config, effective: { agentBin: effective.bin, source: effective.layer } },
  };
}

async function configCommandImpl(args: ConfigArgs): Promise<ConfigResult> {
  const parsed = parseConfigVerb(args, USER_CONFIG_KEYS, "config", USAGE);
  if (!parsed.ok) return parsed.result;
  const { verb } = parsed;
  if (verb.action === "get-all") return getAll();

  const { key } = verb;
  const path = userConfigPath();
  switch (verb.action) {
    case "get": {
      const value = readUserConfig()[key]?.trim() || null;
      return { success: true, message: value ?? "—", data: { path, key, value } };
    }
    case "set": {
      const { value } = verb;
      const failed = await writeOrFail(() => setUserConfigAsync(key, value));
      if (failed) return failed;
      return { success: true, message: `${key} set to "${value}" in ${path}`, data: { path, key, value } };
    }
    case "unset": {
      const failed = await writeOrFail(() => unsetUserConfigAsync(key));
      if (failed) return failed;
      return { success: true, message: `Unset ${key} in ${path}`, data: { path, key, value: null } };
    }
  }
}

/** A malformed config.json makes the write throw; report it instead of crashing. */
async function writeOrFail(write: () => Promise<void>): Promise<ConfigResult | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    return configFail(error instanceof Error ? error.message : String(error));
  }
}

export const configCommand: CLICommand = {
  name: "config",
  description:
    "Get or set machine-wide settings in ~/.use-code-cli/config.json (agentBin: used after project config and GLOBAL_AGENT_BIN)",
  inputSchema: ConfigArgsSchema,
  positionalKeys: ["action", "key", "value"],
  execute: (args) => configCommandImpl(args as ConfigArgs),
  examples: [
    "use-code-cli config get-all",
    "use-code-cli config get agentBin",
    "use-code-cli config set agentBin /opt/bin/claude",
    "use-code-cli config unset agentBin",
  ],
};
