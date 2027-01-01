import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { AGENT_BIN_LAYER_LABEL, resolveAgentBin } from "../../lib/agent-bin";
import { ACTION_DESCRIPTION, configFail, parseConfigVerb, writeOrFail, type ConfigResult } from "../../lib/config-verbs";
import {
  USER_CONFIG_KEYS,
  isEmail,
  readUserConfig,
  setUserConfigAsync,
  unsetUserConfigAsync,
  userAdminMail,
  userConfigStore,
  userSddDir,
} from "../../lib/stores/user-config-store";

const ConfigArgsSchema = z.object({
  action: z.string().optional().describe(ACTION_DESCRIPTION),
  key: z.string().min(1).optional().describe(`Config key (${USER_CONFIG_KEYS.join(", ")})`),
  value: z.string().optional().describe("New value, for set"),
});

type ConfigArgs = z.infer<typeof ConfigArgsSchema>;

const USAGE = "Usage: use-code-cli config get <key> | set <key> <value> | get-all | unset <key>";

/** INFO: Warning lines for a stored adminMail that is not an email address, which only a hand edit of config.json can leave; empty otherwise. */
function adminMailWarning(): string[] {
  const stored = readUserConfig().adminMail?.trim();
  if (!stored || userAdminMail()) return [];
  return [`Warning: adminMail "${stored}" is not an email address, so it is ignored. Run: use-code-cli config set adminMail <email>`];
}

/** REASON: sddDir reads as a full path because a shell does not expand a "~" that comes from command output. adminMail reads as push sending sees it. */
function effectiveValue(key: (typeof USER_CONFIG_KEYS)[number]): string | null {
  switch (key) {
    case "sddDir":
      return userSddDir() ?? null;
    case "adminMail":
      return userAdminMail() ?? null;
    default:
      return readUserConfig()[key]?.trim() || null;
  }
}

function getAll(): ConfigResult {
  const path = userConfigStore.path();
  const config = readUserConfig();
  const effective = resolveAgentBin();
  const sddDir = userSddDir();
  const lines = [
    path,
    `  agentBin  ${config.agentBin?.trim() || "—"}`,
    `  sddDir    ${sddDir ?? "—"}`,
    `  adminMail ${userAdminMail() ?? "—"}`,
    `Effective agentBin: ${effective.bin || "—"} (from ${AGENT_BIN_LAYER_LABEL[effective.layer]}; a project config overrides it)`,
    ...adminMailWarning(),
  ];
  return {
    success: true,
    message: lines.join("\n"),
    data: { path, config, effective: { agentBin: effective.bin, source: effective.layer, sddDir: sddDir ?? null } },
  };
}

async function configCommandImpl(args: ConfigArgs): Promise<ConfigResult> {
  const parsed = parseConfigVerb(args, USER_CONFIG_KEYS, "config", USAGE);
  if (!parsed.ok) return parsed.result;
  const { verb } = parsed;
  if (verb.action === "get-all") return getAll();

  const { key } = verb;
  const path = userConfigStore.path();
  switch (verb.action) {
    case "get": {
      const value = effectiveValue(key);
      const warning = key === "adminMail" ? adminMailWarning() : [];
      return { success: true, message: [value ?? "—", ...warning].join("\n"), data: { path, key, value } };
    }
    case "set": {
      const { value } = verb;
      if (key === "adminMail" && !isEmail(value)) {
        return configFail(`adminMail needs an email address such as alice@example.com; got "${value}".`);
      }
      if (key === "sddDir" && !/^(\/|~$|~\/)/.test(value)) {
        return configFail(`sddDir needs a full path or one starting with ~/, such as ~/workspace/sdd; got "${value}".`);
      }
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

export const configCommand: CLICommand = {
  name: "config",
  description:
    "Get or set machine-wide settings in ~/.use-code-cli/config.json (agentBin: used when the project config has none; sddDir: parent folder, a project without its own sddDir uses <sddDir>/<project name>; adminMail: contact email sent to push services with web notifications)",
  inputSchema: ConfigArgsSchema,
  positionalKeys: ["action", "key", "value"],
  execute: (args) => configCommandImpl(args as ConfigArgs),
  examples: [
    "use-code-cli config get-all",
    "use-code-cli config get agentBin",
    "use-code-cli config set agentBin /opt/bin/claude",
    "use-code-cli config unset agentBin",
    "use-code-cli config set sddDir ~/workspace/sdd",
    "use-code-cli config set adminMail alice@example.com",
  ],
};
