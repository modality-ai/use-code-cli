import { join } from "node:path";
import { z } from "zod";
import { defineCliConfig } from "modality-cli-kit";
import { methodsDir, skillSourceDir } from "../lib/methods-dir";
import { registry, CLI_NAME, TAGLINE } from "../scripts/registry";

/**
 * REASON: The CLI runner (src/lib/cli-core.ts) is built from this one config, and the aiTool
 * (src/scripts/index.ts) prints that runner's help, so no-argument help and `--help` are identical.
 */
export const cliConfig = defineCliConfig({
  cliName: CLI_NAME,
  tagline: TAGLINE,
  registry,
  globalOptionsSchema: z.object({
    help: z.boolean().optional().describe("Show this help message"),
    json: z.boolean().optional().describe("Output in JSON format"),
  }),
  methodsDir: methodsDir(),
  // REASON: The kit's fallback is src/SKILL.mdx beside the methods folder, which does not exist under ~/.use-code-cli,
  // so without this path a bare `skill` lists the methods instead of printing the skill.
  defaultSkillPath: join(skillSourceDir(), "SKILL.mdx"),
});
