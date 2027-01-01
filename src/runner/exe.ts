import { runCli } from "../lib/cli-core";
import { provideEmbeddedReact } from "../lib/embedded-react";
import { selfProgramOf } from "../lib/self-command";

/**
 * INFO: The entry of the compiled executable (tools/build-exe.ts): the CLI, plus the hidden subcommands that
 * selfCommand() starts, and the ones that the Mac app runs (src/runner/app-command.ts). They are not registered as
 * commands, so neither `--help` nor aiTool knows them.
 */
export async function runExe(): Promise<void> {
  provideEmbeddedReact();
  const hidden = process.argv[2];
  if (hidden === "__app" || hidden === "__app-session") {
    const { runAppCommand, printAppSession } = await import("./app-command");
    process.exit(hidden === "__app" ? await runAppCommand(process.argv.slice(3)) : await printAppSession());
  }
  const program = selfProgramOf(hidden);
  if (!program) process.exit(await runCli());
  // REASON: The host scripts read their arguments from process.argv, as they do when Bun runs them directly.
  process.argv.splice(2, 1);
  if (program === "server") await (await import("./server")).start();
  else if (program === "pty-host") await import("../scripts/pty-host");
  else await import("../scripts/send-hold-host");
}
