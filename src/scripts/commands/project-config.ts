import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { AGENT_BIN_LAYER_LABEL, resolveAgentBin } from "../../lib/agent-bin";
import { ACTION_DESCRIPTION, configFail, parseConfigVerb, writeOrFail, type ConfigResult } from "../../lib/config-verbs";
import { resolveProject } from "../../lib/project-run";
import type { ProjectInfo } from "../../lib/projects";
import {
  getProjectConfig,
  getProjectPo,
  projectStore,
  setProjectConfigAsync,
  unsetProjectConfigKeysAsync,
} from "../../lib/stores/project-store";
import { configString } from "../../lib/stores/helper/config-string";

/** Every key `use-code-cli project config` accepts, in display order. */
const PROJECT_CONFIG_KEYS = ["po", "agentBin"] as const;

const ProjectConfigArgsSchema = z.object({
  action: z.string().optional().describe(ACTION_DESCRIPTION),
  key: z.string().min(1).optional().describe(`Config key (${PROJECT_CONFIG_KEYS.join(", ")})`),
  value: z.string().optional().describe("New value, for set"),
  project: z
    .string()
    .min(1)
    .optional()
    .describe("Project workspace path, directory name, or unique path suffix (default: current working directory)"),
});

type ProjectConfigArgs = z.infer<typeof ProjectConfigArgsSchema>;

const USAGE =
  "Usage: use-code-cli project config get <key> | set <key> <value> | get-all | unset <key> [--project <target>]";

/** Stored values plus what is in effect: the default po and the resolved agentBin. */
function getAll({ dir, cwd }: ProjectInfo): ConfigResult {
  const stored = getProjectConfig(dir);
  const agentBin = resolveAgentBin(dir);
  const po = getProjectPo(dir, cwd);
  const lines = [
    cwd,
    `  po        ${po}${configString(stored.po) ? "" : " (default)"}`,
    `  agentBin  ${agentBin.bin || "—"} (from ${AGENT_BIN_LAYER_LABEL[agentBin.layer]})`,
  ];
  return {
    success: true,
    message: lines.join("\n"),
    data: {
      dir,
      cwd,
      path: projectStore.path(),
      config: { po: stored.po ?? null, agentBin: stored.agentBin ?? null },
      effective: { po, agentBin: agentBin.bin, agentBinSource: agentBin.layer },
    },
  };
}

async function projectConfig(args: ProjectConfigArgs): Promise<ConfigResult> {
  const parsed = parseConfigVerb(args, PROJECT_CONFIG_KEYS, "project config", USAGE);
  if (!parsed.ok) return parsed.result;
  const { verb } = parsed;

  const found = await resolveProject(args.project);
  if (!found.ok) return configFail(found.message);
  if (verb.action === "get-all") return getAll(found.proj);

  const { key } = verb;
  const { dir, cwd } = found.proj;
  const data = { dir, cwd, path: projectStore.path(), key };
  switch (verb.action) {
    case "get": {
      const value = configString(getProjectConfig(dir)[key]) ?? null;
      return { success: true, message: value ?? "—", data: { ...data, value } };
    }
    case "set": {
      const { value } = verb;
      const failed = await writeOrFail(() => setProjectConfigAsync(dir, { [key]: value }));
      if (failed) return failed;
      return { success: true, message: `${key} set to "${value}" for ${cwd}`, data: { ...data, value } };
    }
    case "unset": {
      const failed = await writeOrFail(() => unsetProjectConfigKeysAsync(dir, [key]));
      if (failed) return failed;
      return { success: true, message: `Unset ${key} for ${cwd}`, data: { ...data, value: null } };
    }
  }
}

export const projectConfigCommand: CLICommand = {
  name: "project-config",
  description:
    "Get or set one project's settings (po, agentBin) in ~/.use-code-cli/projects.json; also `project config`",
  inputSchema: ProjectConfigArgsSchema,
  positionalKeys: ["action", "key", "value"],
  execute: (args) => projectConfig(args as ProjectConfigArgs),
  examples: [
    "use-code-cli project config get-all",
    "use-code-cli project config get po",
    "use-code-cli project config set agentBin /opt/bin/claude",
    "use-code-cli project config set po po-stock --project use-stock",
    "use-code-cli project config unset agentBin --project use-stock",
  ],
};
