import type { CLICommand } from "modality-cli-kit";
import { ProjectRunArgsSchema, runProjectCommand, type ProjectRunDeps, type ProjectRunArgs } from "../../lib/project-run";

export const projectRunCommand: CLICommand<ProjectRunDeps, ProjectRunArgs, any> = {
  name: "project-run",
  aliases: ["project-exec", "run-project"],
  description: "Run a shell command in a resolved project's working directory",
  inputSchema: ProjectRunArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => runProjectCommand(args),
  create: (deps) => (args) => runProjectCommand(args, deps),
  examples: [
    "use-code-cli project-run /w/proj --- ls -la",
    "use-code-cli project-run --project /w/proj --- echo hello",
    "use-code-cli project-run /w/proj \"echo hello\"",
  ],
};
