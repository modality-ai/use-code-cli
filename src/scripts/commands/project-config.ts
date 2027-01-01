import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { AGENT_BIN_LAYER_LABEL, resolveAgentBin } from "../../lib/agent-bin";
import { ACTION_DESCRIPTION, configFail, parseConfigVerb, writeOrFail, type ConfigResult } from "../../lib/config-verbs";
import { resolveProject } from "../../lib/project-run";
import type { ProjectInfo } from "../../lib/projects";
import {
  getProjectConfig,
  getProjectSddDir,
  getProjectSettings,
  projectStore,
  setProjectConfigAsync,
  unsetProjectConfigKeysAsync,
} from "../../lib/stores/project-store";
import { SDD_DIR_SOURCE_SUFFIX } from "../../lib/stores/helper/sdd-dir-source";
import { configString } from "../../lib/stores/helper/config-string";

/** INFO: Every key `use-code-cli project config` accepts, in display order. */
const PROJECT_CONFIG_KEYS = ["po", "agentBin", "sddDir"] as const;
type ProjectConfigKey = (typeof PROJECT_CONFIG_KEYS)[number];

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

/** INFO: Stored values plus what is in effect: the default po, the resolved agentBin and the absolute sddDir. */
function getAll({ dir, cwd }: ProjectInfo): ConfigResult {
  const stored = getProjectConfig(dir);
  const agentBin = resolveAgentBin(dir);
  const { po, sddDir } = getProjectSettings(dir, cwd);
  const lines = [
    cwd,
    `  po        ${po.effective}${po.isDefault ? " (default)" : ""}`,
    `  agentBin  ${agentBin.bin || "—"} (from ${AGENT_BIN_LAYER_LABEL[agentBin.layer]})`,
    `  sddDir    ${sddDir.effective}${SDD_DIR_SOURCE_SUFFIX[sddDir.source]}`,
  ];
  return {
    success: true,
    message: lines.join("\n"),
    data: {
      dir,
      cwd,
      path: projectStore.path(),
      config: { po: stored.po ?? null, agentBin: stored.agentBin ?? null, sddDir: stored.sddDir ?? null },
      effective: {
        po: po.effective,
        agentBin: agentBin.bin,
        agentBinSource: agentBin.layer,
        sddDir: sddDir.effective,
        sddDirSource: sddDir.source,
      },
    },
  };
}

/** REASON: sddDir reads as its effective path so callers always get a usable directory; other keys read as stored. */
function readKey(key: ProjectConfigKey, { dir, cwd }: ProjectInfo): string | null {
  if (key === "sddDir") return getProjectSddDir(dir, cwd);
  return configString(getProjectConfig(dir)[key]) ?? null;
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
      const value = readKey(key, found.proj);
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
    "Get or set one project's settings (po, agentBin, sddDir) in ~/.use-code-cli/projects.json; also `project config`",
  inputSchema: ProjectConfigArgsSchema,
  positionalKeys: ["action", "key", "value"],
  execute: (args) => projectConfig(args as ProjectConfigArgs),
  examples: [
    "use-code-cli project config get-all",
    "use-code-cli project config get po",
    "use-code-cli project config set agentBin /opt/bin/claude",
    "use-code-cli project config set po po-my-project --project my-project",
    "use-code-cli project config set sddDir docs/specs",
    "use-code-cli project config get sddDir",
    "use-code-cli project config unset agentBin --project my-project",
  ],
};
