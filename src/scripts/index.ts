import type { AITool } from "modality-mcp-kit";

import {
  createFlatCommandSchema,
  resolveAiToolCommand,
} from "modality-cli-kit";
import { z } from "zod";
import { registry } from "./registry";

/**
 * SkillSchema addresses the whole command bundle: a `command` field selecting
 * which registered command to run, plus every command's args flattened at the
 * top level (relaxed to optional). Built from the registry so it stays in sync
 * as commands are added. Invoke as `<skill> <command> --arg ...` or
 * `<skill> --command <command> --arg ...`.
 */
export const SkillSchema = createFlatCommandSchema(registry.all);

type SkillProps = z.infer<typeof SkillSchema>;

export const aiTool: AITool = {
  inputSchema: SkillSchema,

  async execute(props: SkillProps) {
    const { cli } = await import("../lib/cli-core");
    const { command, ...args } = resolveAiToolCommand(props, {
      defaultCommands: cli.defaultCommandNames,
    });

    if (!command) {
      console.log(cli.getHelp());
      return;
    } else {
      return registry.execute(String(command), args);
    }
  },
};
